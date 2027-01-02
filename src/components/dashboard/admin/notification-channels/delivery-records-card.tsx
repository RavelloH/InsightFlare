import { Badge } from "@insightflare/ui/badge";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@insightflare/ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@insightflare/ui/table";
import { useQuery } from "@tanstack/react-query";

import { useAccountPreferences } from "@/components/time-zone-provider";
import { intlLocale } from "@/lib/dashboard/format";
import { requestAdminService } from "@/lib/dashboard-api/client/admin-service";
import type { Locale } from "@/lib/i18n/config";
import type { AppMessages } from "@/lib/i18n/messages";
import type { NotificationDeliveryRecord } from "@/lib/notifications/edge/delivery-records";

/** What became of the latest messages; absent until there is one. */
export function DeliveryRecordsCard({
  locale,
  messages,
  userId,
  teamId,
  className,
}: {
  locale: Locale;
  messages: AppMessages;
  userId: string;
  /** Left out for the person's own channels. */
  teamId?: string;
  className?: string;
}) {
  const copy = messages.notificationChannels.records;
  const { timeZone } = useAccountPreferences();
  const { data } = useQuery({
    // Under the channels, so that reloading them reloads this too.
    queryKey: [
      "dashboard",
      "notification-channels",
      userId,
      teamId,
      "deliveries",
    ],
    queryFn: ({ signal }) =>
      requestAdminService<NotificationDeliveryRecord[]>(
        "notification-channels/deliveries",
        { params: teamId ? { teamId } : { owner: "personal" }, signal },
      ),
    enabled: typeof window !== "undefined",
  });
  if (!data?.length) return null;

  const time = new Intl.DateTimeFormat(intlLocale(locale), {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone,
  });
  const statuses: Record<string, string> = copy.statuses;
  const reasons: Record<string, string> = copy.reasons;
  const detail = ({ reason, httpStatus }: NotificationDeliveryRecord) =>
    reason
      ? (reasons[reason] ?? reason)
      : httpStatus
        ? `HTTP ${httpStatus}`
        : "";

  return (
    <Card className={className}>
      <CardHeader>
        <CardTitle>{copy.title}</CardTitle>
        <CardDescription>{copy.subtitle}</CardDescription>
      </CardHeader>
      <CardContent>
        <div className="max-h-96 overflow-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{copy.time}</TableHead>
                <TableHead>{copy.rule}</TableHead>
                <TableHead>{copy.channel}</TableHead>
                <TableHead>{copy.result}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.map((record) => (
                <TableRow key={record.id}>
                  <TableCell className="whitespace-nowrap tabular-nums">
                    {time.format(record.createdAt * 1000)}
                  </TableCell>
                  <TableCell>{record.ruleName ?? "-"}</TableCell>
                  <TableCell>{record.channelName}</TableCell>
                  <TableCell>
                    <Badge
                      variant={
                        record.status === "accepted" ? "secondary" : "outline"
                      }
                    >
                      {statuses[record.status] ?? record.status}
                    </Badge>
                    <span className="ml-2 text-muted-foreground">
                      {detail(record)}
                    </span>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      </CardContent>
    </Card>
  );
}
