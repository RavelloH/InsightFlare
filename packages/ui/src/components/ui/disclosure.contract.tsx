import {
  type ComponentFixture,
  defineComponentContract,
} from "../../contracts/component-contract";
import { Disclosure, type DisclosureProps } from "./disclosure";

const disclosureFixtures = [
  {
    id: "disclosure.scenario.collapsed",
    title: "Collapsed",
    presentation: { kind: "scenario", scenario: "collapsed" },
    props: {
      title: "Connection details",
      children: "Additional connection and authorization information.",
      defaultOpen: false,
    },
  },
  {
    id: "disclosure.scenario.expanded",
    title: "Expanded",
    presentation: { kind: "scenario", scenario: "expanded" },
    props: {
      title: "Connection details",
      children: "Additional connection and authorization information.",
      defaultOpen: true,
    },
  },
] as const satisfies readonly ComponentFixture<DisclosureProps>[];

export const disclosureContract = defineComponentContract<DisclosureProps>({
  id: "disclosure",
  title: "Disclosure",
  category: "Feedback",
  categoryId: "feedback",
  description: "Accessible inline disclosure with animated content height.",
  fixtures: disclosureFixtures,
  render: (props) => <Disclosure {...props} />,
});
