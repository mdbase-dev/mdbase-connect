import { select, t } from "@lingui/core/macro";
import { useLocaleRevision, i18n } from "@mdbase-dev/ui/i18n";
import React, { useRef } from "react";
import { flushSync } from "react-dom";
import { ApprovalPrompt } from "./approval-prompt";
import { groupedApprovalCode } from "./daemon-view.mjs";
import { PageControls, SectionHeading } from "./ui-components";

type Act = (action: () => Promise<unknown>) => Promise<void>;

export const DEVICE_REQUESTS_PER_PAGE = 20;

/** Other computers of yours asking to open a Private collection this computer has. */
export function DeviceRequests({ devices, page, onPageChange, names, busy, onAct, onNotice }: {
  devices: PendingDevice[];
  page: number;
  onPageChange(page: number): void;
  names: Record<string, string>;
  busy: boolean;
  onAct: Act;
  onNotice(value: string): void;
}) {
  useLocaleRevision();
  const list = useRef<HTMLDivElement>(null);
  if (devices.length === 0) return null;
  const pages = Math.ceil(devices.length / DEVICE_REQUESTS_PER_PAGE);
  const start = page * DEVICE_REQUESTS_PER_PAGE;
  function changePage(next: number) {
    flushSync(() => onPageChange(next));
    list.current?.querySelector<HTMLElement>(".approval-prompt")?.focus();
  }
  return (
    <section className="device-requests">
      <SectionHeading title={t(i18n)`Waiting for you`} note={t(i18n)`Allow only a computer you are setting up yourself.`} />
      {pages > 1 && <PageControls label={t(i18n)`Waiting for you`} current={page} pages={pages} onChange={changePage} />}
      <div ref={list} className="request-list">{(pages > 1 ? devices.slice(start, start + DEVICE_REQUESTS_PER_PAGE) : devices).map((device) => (
        <DeviceRequest key={`${device.collection}/${device.device}`} device={device} collection={names[device.collection] ?? device.collection_name ?? t(i18n)`a Private collection`} busy={busy} onAct={onAct} onNotice={onNotice} />
      ))}</div>
    </section>
  );
}

function DeviceRequest({ device, collection, busy, onAct, onNotice }: {
  device: PendingDevice;
  collection: string;
  busy: boolean;
  onAct: Act;
  onNotice(value: string): void;
}) {
  useLocaleRevision();
  const who = device.name ?? select(device.kind, {
    desktop: "Another computer",
    mobile: "Another phone",
    other: "Another device",
  });
  return <ApprovalPrompt
    commandId={`device:${device.collection}/${device.device}`}
    title={t(i18n)`${who} wants to open ${collection}`}
    check={<div aria-live="polite">
      {device.sas ? <>
        <span>{t(i18n)`Only allow if this matches the code on ${who}`}</span>
        <strong className="approval-code">{groupedApprovalCode(device.sas)}</strong>
      </> : <span>{t(i18n)`Preparing comparison code…`}</span>}
    </div>}
    approveDisabled={!device.sas}
    approveLabel={t(i18n)`Allow`}
    declineLabel={t(i18n)`Deny`}
    busy={busy}
    onDecline={() => void onAct(async () => {
      await window.mdbaseConnect.rejectDevice(device.collection, device.device);
      onNotice(t(i18n)`${who} was not given access to ${collection}.`);
    })}
    onApprove={() => void onAct(async () => {
      if (!device.sas) return;
      onNotice(t(i18n)`Allowing ${who}…`);
      await window.mdbaseConnect.approveDevice(device.collection, device.device, device.sas);
      onNotice(t(i18n)`${who} can now open ${collection}.`);
    })}
  />;
}
