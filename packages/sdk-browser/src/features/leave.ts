// For plugins that sum something up when its page is left.
import { S } from "../kernel";
import { hideHooks } from "./hide";

export function onLeave(run: () => void) {
  const nextVisit = S.onVisit_;
  S.onVisit_ = (visit) => {
    nextVisit?.(visit);
    run();
  };
  const nextSkip = S.onSkip_;
  S.onSkip_ = () => {
    nextSkip?.();
    run();
  };
  hideHooks.push((leave) => {
    if (leave) run();
  });
}
