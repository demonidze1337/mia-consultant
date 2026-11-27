/**
 * Public surface of `@mia/core` (Milestone 1).
 *
 * Boss-owned modules (`contracts`, `security`) are re-exported unchanged; this barrel only wires
 * the new foundation modules into the package entry point.
 */

export * from './contracts.js';
export * from './security.js';
export * from './storage.js';
export * from './validation.js';
export * from './i18n.js';
export * from './knowledge.js';
export * from './buffer.js';
