// Static discovery guidance. Reading help must not import installer or service code.
export const EXTENSION_GUIDE = `Find a tool on this host before building one:
  scout extensions --json         Inspect installations, refusals and views
  scout help <verb> --json        Read the selected provider and installed help without running it

Example: "Which changes are ready for review?"
If the reviews sample is installed, read scout help reviews --json first.
Try the sample or adapt it: https://openscout.app/docs/mcp-extensions
Preview with fictional data. Ask before installing code or widening access.`;
