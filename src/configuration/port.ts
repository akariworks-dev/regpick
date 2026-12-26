import { Context } from "effect";
import type { ResolvedRegpickConfig } from "@/domain/configModel.js";

export class ConfigTag extends Context.Service<ConfigTag, ResolvedRegpickConfig>()(
  "RegpickConfig",
) {}
