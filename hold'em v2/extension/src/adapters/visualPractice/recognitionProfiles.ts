/**
 * Which card recogniser reads a given environment's cards, chosen EXPLICITLY.
 *
 *   "text"          cardRecognition.ts - the practice page's text-style cards
 *                   ("8D" as one line of text). The default, and unchanged.
 *   "stackedIndex"  stackedIndexRecognition.ts - rank above a drawn pip, with a
 *                   mirrored second index.
 *
 * Two rules keep this safe:
 *   - A recogniser never inspects URLs. The profile arrives as an argument;
 *     only profileForEnvironment() below maps an environment to one, from a
 *     small table, and an unknown environment gets the default.
 *   - There is no fallback chain. A crop read under the wrong profile comes
 *     back unconfident, it is not quietly handed to the other algorithm.
 *
 * New environments are added by registering a recogniser in RECOGNIZERS and a
 * row in ENVIRONMENT_PROFILES.
 */

import { recognizeCard, type CardRecognitionResult, type CardTemplates, type RawCrop } from "./cardRecognition";
import { recognizeStackedCard, type StackedIndexTemplates } from "./stackedIndexRecognition";

export type RecognitionProfile = "text" | "stackedIndex";

export const DEFAULT_RECOGNITION_PROFILE: RecognitionProfile = "text";

/** Lazy template providers, so only the profile in use ever builds its templates. */
export interface ProfileTemplateSource {
  text(): CardTemplates;
  stackedIndex(): StackedIndexTemplates;
}

const RECOGNIZERS: Record<RecognitionProfile, (crop: RawCrop, source: ProfileTemplateSource) => CardRecognitionResult> = {
  text: (crop, source) => recognizeCard(crop, source.text()),
  stackedIndex: (crop, source) => recognizeStackedCard(crop, source.stackedIndex()),
};

export function recognizeWithProfile(profile: RecognitionProfile, crop: RawCrop, source: ProfileTemplateSource): CardRecognitionResult {
  return RECOGNIZERS[profile](crop, source);
}

interface EnvironmentProfile {
  readonly id: string;
  /** Local-only hosts these test environments are served from. */
  readonly pathPrefix: string;
  readonly profile: RecognitionProfile;
}

const LOCAL_HOSTS: readonly string[] = ["localhost", "127.0.0.1"];

export const ENVIRONMENT_PROFILES: readonly EnvironmentProfile[] = [
  // The live-like rendering fixture (test-fixtures/live-like/), whose cards are stacked-index pip art.
  { id: "live-like-fixture", pathPrefix: "/casino-practice/live-like/", profile: "stackedIndex" },
];

/** The profile for the page at `url`; anything unrecognised - including no URL - is the default text profile. */
export function profileForEnvironment(url: string | undefined): RecognitionProfile {
  if (!url) return DEFAULT_RECOGNITION_PROFILE;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return DEFAULT_RECOGNITION_PROFILE;
  }
  if (!LOCAL_HOSTS.includes(parsed.hostname)) return DEFAULT_RECOGNITION_PROFILE;
  const match = ENVIRONMENT_PROFILES.find((e) => parsed.pathname.startsWith(e.pathPrefix));
  return match ? match.profile : DEFAULT_RECOGNITION_PROFILE;
}
