import * as React from "react";

export interface UiLabels {
  sidebarTitle: string;
  sidebarMobileDescription: string;
  toggleSidebar: string;
  close: string;
  loading: string;
  breadcrumb: string;
  more: string;
  copy: string;
  copied: string;
  copyFailed: string;
}

export const DEFAULT_UI_LABELS: UiLabels = {
  sidebarTitle: "Sidebar",
  sidebarMobileDescription: "Displays the mobile sidebar.",
  toggleSidebar: "Toggle Sidebar",
  close: "Close",
  loading: "Loading",
  breadcrumb: "breadcrumb",
  more: "More",
  copy: "Copy",
  copied: "Copied",
  copyFailed: "Copy failed",
};

const UiLabelsContext = React.createContext<UiLabels>(DEFAULT_UI_LABELS);

export interface UiLabelsProviderProps {
  labels?: Partial<UiLabels>;
  children: React.ReactNode;
}

export function UiLabelsProvider({ labels, children }: UiLabelsProviderProps) {
  const parentLabels = React.useContext(UiLabelsContext);
  const sidebarTitle = labels?.sidebarTitle ?? parentLabels.sidebarTitle;
  const sidebarMobileDescription =
    labels?.sidebarMobileDescription ?? parentLabels.sidebarMobileDescription;
  const toggleSidebar = labels?.toggleSidebar ?? parentLabels.toggleSidebar;
  const close = labels?.close ?? parentLabels.close;
  const loading = labels?.loading ?? parentLabels.loading;
  const breadcrumb = labels?.breadcrumb ?? parentLabels.breadcrumb;
  const more = labels?.more ?? parentLabels.more;
  const copy = labels?.copy ?? parentLabels.copy;
  const copied = labels?.copied ?? parentLabels.copied;
  const copyFailed = labels?.copyFailed ?? parentLabels.copyFailed;

  const value = React.useMemo<UiLabels>(
    () => ({
      sidebarTitle,
      sidebarMobileDescription,
      toggleSidebar,
      close,
      loading,
      breadcrumb,
      more,
      copy,
      copied,
      copyFailed,
    }),
    [
      sidebarTitle,
      sidebarMobileDescription,
      toggleSidebar,
      close,
      loading,
      breadcrumb,
      more,
      copy,
      copied,
      copyFailed,
    ],
  );

  return (
    <UiLabelsContext.Provider value={value}>
      {children}
    </UiLabelsContext.Provider>
  );
}

export function useUiLabels(): UiLabels {
  return React.useContext(UiLabelsContext);
}
