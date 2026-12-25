// Stored teachingMode values are "online" | "in-person" | "both" (see Request model).
// Older clients/filters send "in_person" or "home"; legacy rows may hold those too.
export const IN_PERSON_TEACHING_MODE_VALUES = ["in-person", "in_person", "home"];

export function isInPersonTeachingMode(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const normalised = value.trim().toLowerCase().replace(/[\s_]+/g, "-");
  return normalised === "in-person" || normalised === "home";
}

/** Mongo filter for a requested teaching-mode query value, or undefined for "all"/empty. */
export function buildTeachingModeFilter(value: unknown): string | { $in: string[] } | undefined {
  if (value === undefined || value === null || value === "" || value === "all") return undefined;
  if (value === "online") return { $in: ["online", "both"] };
  if (isInPersonTeachingMode(value)) return { $in: [...IN_PERSON_TEACHING_MODE_VALUES, "both"] };
  return String(value);
}
