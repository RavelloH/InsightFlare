import { Toaster } from "@insightflare/ui/sonner";

import { useTheme } from "@/components/theme-provider";

export function AppToaster() {
  const { theme } = useTheme();

  return (
    <Toaster
      theme={theme}
      // Messages stay clear of buttons in a page footer.
      className="transition-[bottom] duration-200 motion-reduce:transition-none [body:has([data-page-footer]:not(:empty))_&]:bottom-20!"
    />
  );
}
