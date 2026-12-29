export const PHYSICAL_ATTRIBUTES = [
  'vision',
  'hearing',
  'speech',
  'intellectual',
  'movement',
  'smell',
  'touch',
] as const;

export type PhysicalAttributeKey = (typeof PHYSICAL_ATTRIBUTES)[number];

/** Attributes that parents, students and linked adults may see as a band (URF, 26 December 2026). */
export const BANDED_PHYSICAL_ATTRIBUTES: ReadonlyArray<PhysicalAttributeKey> = [
  'vision',
  'hearing',
  'movement',
];

const PHYSICAL_ATTRIBUTE_SET: ReadonlySet<string> = new Set(PHYSICAL_ATTRIBUTES);

/**
 * Normalises a physical attribute key to one of the 7 seeded Physical keys.
 * Per build spec / BRIEF rule 4, "mobility" maps to "movement".
 */
export function toPhysicalAttributeKey(
  key: string | null | undefined,
): PhysicalAttributeKey | null {
  if (!key || typeof key !== 'string') {
    return null;
  }
  const normalized = key.trim().toLowerCase();
  if (normalized === 'mobility' || normalized === 'locomotor') {
    return 'movement';
  }
  if (PHYSICAL_ATTRIBUTE_SET.has(normalized)) {
    return normalized as PhysicalAttributeKey;
  }
  return null;
}
