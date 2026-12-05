import type { Envelope } from '../shared/bus.js';

/** Every stream name in one place. See docs/events.md for shapes, producers and consumers. */
export const Streams = {
  applicantConfirmed: 'ev:applicant.confirmed',
  photoUpdated: 'ev:applicant.photo_updated',
  allocationCompleted: 'ev:allocation.completed',
  admitCardIssued: 'ev:admitcard.issued',
  answerKeyPublished: 'ev:answerkey.published',
  marksNormalised: 'ev:marks.normalised',
  // work queues
  allocationJobs: 'job:allocation',
  admitCardsUrgent: 'job:admitcards:urgent',
  admitCardsBulk: 'job:admitcards:bulk',
  scoringJobs: 'job:scoring',
} as const;

export type ApplicantConfirmedV2 = {
  applicantId: string;
  name: string;
  districts: string[]; // preference order
  accessibility: { groundFloor: boolean; scribe: boolean };
  appliedAt: string;
  photoVersion: number;
};

/**
 * Upcasters turn an older message shape into the newest one, so a consumer only has to understand
 * the latest version while producers on the old version keep running side by side.
 * applicant.confirmed v1 had flat fields; v2 groups accessibility needs.
 */
const upcasters: Record<string, (d: any) => any> = {
  'applicant.confirmed@1': (d) => ({
    applicantId: d.applicantId,
    name: d.name ?? 'Candidate',
    districts: d.districtPrefs,
    accessibility: { groundFloor: !!d.needsGroundFloor, scribe: !!d.needsScribe },
    appliedAt: d.appliedAt,
    photoVersion: d.photoVersion ?? 1,
  }),
};

export function upcast(env: Envelope): Envelope {
  let e = env;
  while (upcasters[`${e.type}@${e.v}`]) e = { ...e, data: upcasters[`${e.type}@${e.v}`](e.data), v: e.v + 1 };
  return e;
}
