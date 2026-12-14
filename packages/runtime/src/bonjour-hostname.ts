export function stripBonjourCollisionSuffix(value: string): string {
  if (!value || typeof value !== "string") return "";
  let trimmed = value.trim();

  // Check if ending with .local
  const isDotLocal = /\.local\.?$/i.test(trimmed);
  if (isDotLocal) {
    trimmed = trimmed.replace(/\.local\.?$/i, "");
  }

  // Check if ending with -local or -local-openscout (for qualifiers / node IDs)
  const isHyphenLocalOpenscout = /-local-openscout$/i.test(trimmed);
  const isHyphenLocal = !isHyphenLocalOpenscout && /-local$/i.test(trimmed);
  if (isHyphenLocalOpenscout) {
    trimmed = trimmed.replace(/-local-openscout$/i, "");
  } else if (isHyphenLocal) {
    trimmed = trimmed.replace(/-local$/i, "");
  }

  // Only strip numeric collision suffixes if this is an mDNS/Bonjour identifier
  if (!isDotLocal && !isHyphenLocalOpenscout && !isHyphenLocal) {
    return trimmed;
  }

  // Strip trailing numeric collision suffix e.g. -2, -292, -372
  trimmed = trimmed.replace(/(?<=[a-zA-Z].*?)(?:-\d+)+$/, "");

  if (isDotLocal) return `${trimmed}.local`;
  if (isHyphenLocalOpenscout) return `${trimmed}-local-openscout`;
  if (isHyphenLocal) return `${trimmed}-local`;
  return trimmed;
}

/**
 * Compute the canonical mesh node ID for a given node ID or hostname string,
 * stripping volatile Bonjour collision numbering while preserving custom IDs.
 */
export function canonicalMeshNodeId(nodeId: string): string {
  if (!nodeId || typeof nodeId !== "string") return "";
  return stripBonjourCollisionSuffix(nodeId);
}
