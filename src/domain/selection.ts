import { ValidationError } from "@/core/errors.js";
import type { AddFlags, RegistryItem } from "@/domain/models/index.js";

export function validateUpdateSelection(
  components: string[],
  exclude: string[],
  flags: { merge?: boolean; overwrite?: boolean },
) {
  if (flags.merge && flags.overwrite)
    throw new ValidationError({ message: "Choose either --merge or --overwrite." });
  const excluded = new Set(exclude);
  const overlap = components.filter((name) => excluded.has(name));
  if (overlap.length)
    throw new ValidationError({
      message: `Cannot both update and exclude: ${overlap.join(", ")}.`,
    });
}

export function selectItemsFromFlags(
  items: RegistryItem[],
  { all, components }: Pick<AddFlags, "all" | "components">,
) {
  if (all) return items;
  if (!components?.length) return null;

  const names = new Set(components);
  const selected = items.filter((item) => names.has(item.name));
  for (const item of selected) names.delete(item.name);
  if (names.size) {
    return new ValidationError({ message: `Unknown components: ${[...names].join(", ")}` });
  }
  return selected;
}
