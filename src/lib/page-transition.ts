type NavigateOptions = {
  replace?: boolean;
  scroll?: boolean;
};

export type NavigateRequest = {
  href: string;
  replace?: boolean;
  scroll?: boolean;
};

type TransitionHandler = (request: NavigateRequest) => void;

interface RouterLike {
  preload?: (href: string) => Promise<void>;
  push: (href: string, options?: { scroll?: boolean }) => void;
  replace: (href: string, options?: { scroll?: boolean }) => void;
}

let transitionHandler: TransitionHandler | null = null;
let holds = 0;
let swapHandler: ((apply: () => void) => void) | null = null;

/** Navigate without the exit animation, e.g. while leaving may be refused. */
export function holdPageTransition(): () => void {
  holds += 1;
  let released = false;
  return () => {
    if (!released) holds -= 1;
    released = true;
  };
}

export function registerPageTransitionHandler(
  handler: TransitionHandler,
): () => void {
  transitionHandler = handler;
  return () => {
    if (transitionHandler === handler) {
      transitionHandler = null;
    }
  };
}

export function registerPageSwapHandler(
  handler: (apply: () => void) => void,
): () => void {
  swapHandler = handler;
  return () => {
    if (swapHandler === handler) swapHandler = null;
  };
}

/** Play the page transition around a whole-page change that keeps the URL. */
export function swapPageWithTransition(apply: () => void) {
  if (swapHandler) swapHandler(apply);
  else apply();
}

export function navigateWithTransition(
  router: RouterLike,
  href: string,
  options?: NavigateOptions,
) {
  if (transitionHandler && holds === 0) {
    transitionHandler({
      href,
      replace: options?.replace,
      scroll: options?.scroll,
    });
    return;
  }

  if (options?.replace) {
    router.replace(href, { scroll: options?.scroll });
    return;
  }

  router.push(href, { scroll: options?.scroll });
}
