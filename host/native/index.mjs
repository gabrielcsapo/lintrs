// Public `@lintrs/cli/native` surface: author-facing helpers for native Rust rules.
export { nativePlugin } from "./plugin.mjs";
export { withNativeRules } from "./replace.mjs";
export { NativeRuleTester } from "./tester.mjs";
export {
  buildCrate,
  cacheRoot,
  checkCrate,
  nativePrebuiltManifest,
  nativeRustcFlags,
  packageCrate,
  platformKey,
} from "./build.mjs";
export { nativeAbi, nativeHome } from "./home.mjs";
