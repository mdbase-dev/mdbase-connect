import { t } from "@lingui/core/macro";
import { Trans } from "@lingui/react/macro";
import { useLocaleRevision, i18n } from "@mdbase-dev/ui/i18n";
import React, { useMemo, useState } from "react";
import { describeActivity } from "./daemon-view.mjs";
import { Empty, ListFilter, SectionHeading } from "./ui-components";
import { relativeTime } from "./view-model";

export function ActivityView({ entries }: { entries: ActivityEntry[] | null }) {
  const localeRevision = useLocaleRevision();
  const [query, setQuery] = useState("");
  const rows = useMemo(() => entries?.map((entry, index) => {
    const description = describeActivity(entry);
    return {
      key: `${entry.at_ms}-${index}`,
      description,
      searchable: description.toLocaleLowerCase(i18n.locale),
      date: new Date(entry.at_ms).toISOString()
    };
  }) ?? [], [entries, localeRevision]);
  const filter = query.trim().toLocaleLowerCase(i18n.locale);
  const visible = filter ? rows.filter(row => row.searchable.includes(filter)) : rows;
  return (
    <section>
      <SectionHeading title={t(i18n)({ message: "Recent activity", context: "Connect interface" })} note={t(i18n)({ message: "Kept on this computer only: the last 200 changes." })} />
      {((entries && entries.length >= 10) || query) && <ListFilter label={t(i18n)`Filter activity`} value={query} onChange={setQuery} />}
      {entries === null ? <Empty title={t(i18n)({ message: "Activity is unavailable", context: "Connect interface" })} text={t(i18n)({ message: "mdbase could not read this computer's activity. It is retried automatically." })} />
        : entries.length === 0 ? <Empty title={t(i18n)({ message: "No activity yet", context: "Connect interface" })} text={t(i18n)({ message: "App access and collection changes on this computer will be listed here." })} />
          : visible.length === 0 ? <p role="status"><Trans>No activity matches your filter.</Trans></p>
            : <ol className="activity-list">{visible.map(({ key, description, date }) => (
              <li key={key} data-list-item tabIndex={-1}>
                <span>{description}</span>
                <time dateTime={date}>{relativeTime(date)}</time>
              </li>
            ))}</ol>}
    </section>
  );
}
