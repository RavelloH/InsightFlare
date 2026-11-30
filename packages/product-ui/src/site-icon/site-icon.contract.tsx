import { createElement } from "react";
import {
  type ComponentFixture,
  defineComponentContract,
} from "@insightflare/ui/contracts";

import { AdaptiveSiteIcon, type AdaptiveSiteIconProps } from "./index";

export const siteIconFixtures = [
  {
    id: "site-icon.default",
    title: "GitHub",
    props: { src: "https://github.com/favicon.ico", fallback: "G", size: 16 },
  },
  {
    id: "site-icon.google",
    title: "Google",
    props: {
      src: "https://www.google.com/favicon.ico",
      fallback: "G",
      size: 20,
    },
  },
  {
    id: "site-icon.fallback",
    title: "Fallback",
    props: { src: null, fallback: "S", size: 28 },
  },
] as const satisfies readonly ComponentFixture<AdaptiveSiteIconProps>[];

export const siteIconContract = defineComponentContract<AdaptiveSiteIconProps>({
  id: "site-icon",
  title: "Adaptive site icon",
  category: "Product UI / Management",
  categoryId: "product-management",
  fixtures: siteIconFixtures,
  render: (props) => createElement(AdaptiveSiteIcon, props),
});
