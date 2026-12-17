// A `with { type: "file" }` import resolves to the file's path at run
// time (and to an embedded copy in a compiled binary); Bun's types do
// not declare the module shape per extension.
declare module "*.wav" {
  const path: string;
  export default path;
}

declare module "*.txt" {
  const path: string;
  export default path;
}

declare module "*.py" {
  const path: string;
  export default path;
}

declare module "*.swift" {
  const path: string;
  export default path;
}

declare module "*.md" {
  const text: string;
  export default text;
}

declare module "*.flac" {
  const path: string;
  export default path;
}

declare module "*.patch" {
  const path: string;
  export default path;
}

declare module "*.sh" {
  const text: string;
  export default text;
}

declare module "*Containerfile" {
  const text: string;
  export default text;
}

declare module "*Containerfile.browser" {
  const text: string;
  export default text;
}
