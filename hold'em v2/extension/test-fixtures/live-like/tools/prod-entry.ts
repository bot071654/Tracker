// Entry point for bundling the UNMODIFIED production template builder and
// recognizer for a browser page (see bundle-prod.mjs). Test tooling only:
// imports from src/ read-only, and is not part of the extension build.
export { buildCardTemplates } from "../../../src/adapters/visualPractice/cardTemplates";
export { recognizeCard } from "../../../src/adapters/visualPractice/cardRecognition";
export { buildStackedIndexTemplates } from "../../../src/adapters/visualPractice/stackedIndexTemplates";
export { recognizeStackedCard, serializeTemplates } from "../../../src/adapters/visualPractice/stackedIndexRecognition";
