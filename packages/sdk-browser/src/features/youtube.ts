import { api } from "../kernel";
import type { RuntimeConfig } from "@insightflare/sdk-config/runtime";
import { observerFor } from "./remoteMedia";
import "./observation";
declare const cfg: RuntimeConfig;
api.observeYouTubePlayer = observerFor("youtube", cfg.youtube);
