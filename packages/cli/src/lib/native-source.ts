/** The private native source repository. Its builds still write the former
 * name, arach/openscout, which released CLIs require; both names are accepted
 * so the builds can switch to the current one. */
export const NATIVE_CANDIDATE_SOURCE_REPOSITORIES: readonly string[] = ["openscout-app/scout-apps", "arach/openscout"];
