type Tldts = typeof import("tldts");

let loaded: Tldts | undefined;

/**
 * The public suffix list takes longer to parse and index than the rest of the SDK, and many apps
 * never need it. `require` keeps the bundled copy in a function that runs on the first lookup;
 * an `import` would run it whenever the package loads.
 */
const tldts = (): Tldts => (loaded ??= require("tldts"));

export const getDomain: Tldts["getDomain"] = (url, options) => tldts().getDomain(url, options);
export const getDomainWithoutSuffix: Tldts["getDomainWithoutSuffix"] = (url, options) =>
  tldts().getDomainWithoutSuffix(url, options);
export const getPublicSuffix: Tldts["getPublicSuffix"] = (url, options) =>
  tldts().getPublicSuffix(url, options);
