import { live, off, S } from "../kernel";

export const elementAllowed = (feature: string) =>
  live(S.epoch_) && !off(feature);
