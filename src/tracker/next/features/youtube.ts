import { api } from "../kernel";
import type { RuntimeConfig } from "../config";
import { observerFor } from "./remoteMedia";
import "./observation";
declare const cfg: RuntimeConfig;
api.observeYouTubePlayer = observerFor("youtube", cfg.youtube);
