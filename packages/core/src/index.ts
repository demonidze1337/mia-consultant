/**
 * Public surface of `@mia/core`.
 *
 * Boss-owned modules (`contracts`, `security`, `prompts`, `tools`) are re-exported unchanged;
 * this barrel wires the foundation + AI engine modules into the package entry point.
 */

export * from './contracts.js';
export * from './security.js';
export * from './storage.js';
export * from './validation.js';
export * from './stt.js';
export * from './i18n.js';
export * from './knowledge.js';
export * from './buffer.js';
export * from './prompts.js';
export * from './tools.js';
export * from './llm.js';
export * from './engine.js';
