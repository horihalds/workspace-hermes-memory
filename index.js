/**
 * Pi package entry point.
 *
 * Keeping the extension entry at the package root lets Pi label a local
 * checkout by its directory name instead of the nested `src` directory.
 */
export { default } from "./src/index.js";
export * from "./src/index.js";
