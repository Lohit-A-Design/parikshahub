import fs from 'node:fs/promises';
import path from 'node:path';
import { S3Client, PutObjectCommand, GetObjectCommand, HeadObjectCommand, CreateBucketCommand } from '@aws-sdk/client-s3';
import { config } from './config.js';

// Files (sheet images, admit card PDFs) live in object storage, never in Postgres.
// SeaweedFS (S3 API) in docker; a plain folder for quick local runs and unit tests.
export const Buckets = { sheets: 'sheets', admitCards: 'admit-cards' };

const s3 = new S3Client({
  endpoint: config.s3Endpoint,
  region: 'us-east-1',
  forcePathStyle: true,
  credentials: { accessKeyId: config.s3Key, secretAccessKey: config.s3Secret },
});

const fsPath = (bucket: string, key: string) => path.join(config.fsStorageDir, bucket, key);

export async function ensureBuckets() {
  for (const b of Object.values(Buckets)) {
    if (config.storageDriver === 'fs') await fs.mkdir(path.join(config.fsStorageDir, b), { recursive: true });
    else await s3.send(new CreateBucketCommand({ Bucket: b })).catch((e) => {
      if (!/BucketAlready|already/i.test(String(e?.name ?? e?.message))) throw e;
    });
  }
}

export async function putObject(bucket: string, key: string, body: Buffer, contentType: string) {
  if (config.storageDriver === 'fs') {
    const p = fsPath(bucket, key);
    await fs.mkdir(path.dirname(p), { recursive: true });
    const tmp = `${p}.${process.pid}.tmp`;
    await fs.writeFile(tmp, body);
    await fs.rename(tmp, p); // atomic: readers never see half a file
    return;
  }
  await s3.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: body, ContentType: contentType }));
}

export async function getObject(bucket: string, key: string): Promise<Buffer> {
  if (config.storageDriver === 'fs') return fs.readFile(fsPath(bucket, key));
  const r = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
  return Buffer.from(await r.Body!.transformToByteArray());
}

export async function objectExists(bucket: string, key: string) {
  try {
    if (config.storageDriver === 'fs') await fs.stat(fsPath(bucket, key));
    else await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
    return true;
  } catch {
    return false;
  }
}
