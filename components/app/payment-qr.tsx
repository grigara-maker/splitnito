"use client";

import { useEffect, useState } from "react";
import QRCode from "qrcode";

import { buildSpayd } from "@/lib/spayd";
import { formatCzk } from "@/lib/iban";

export function PaymentQr({
  iban,
  amount,
  recipientName,
  message,
}: {
  iban: string;
  amount: number;
  recipientName: string;
  message: string;
}) {
  const spayd = buildSpayd({ iban, amount, recipientName, message });
  // Výsledek je svázaný s konkrétním SPAYD — při změně částky se starý QR
  // nikdy neukáže ani na okamžik.
  const [result, setResult] = useState<{
    spayd: string;
    url: string | null;
    error: boolean;
  } | null>(null);

  useEffect(() => {
    let active = true;
    void QRCode.toDataURL(spayd, { width: 200, margin: 1 })
      .then((url) => {
        if (active) setResult({ spayd, url, error: false });
      })
      .catch(() => {
        if (active) setResult({ spayd, url: null, error: true });
      });
    return () => {
      active = false;
    };
  }, [spayd]);

  const current = result?.spayd === spayd ? result : null;
  const dataUrl = current?.url ?? null;
  const qrError = current?.error ?? false;

  return (
    <div className="mt-3 flex flex-col gap-2 rounded-lg bg-accent/40 p-3 sm:flex-row sm:items-center">
      {dataUrl ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={dataUrl}
          alt="QR platba"
          className="size-40 rounded-lg bg-white p-2 ring-1 ring-border"
        />
      ) : qrError ? (
        <div className="flex size-40 items-center justify-center rounded-lg bg-muted p-3 text-center text-xs text-destructive">
          QR kód se nepodařilo vytvořit.
        </div>
      ) : (
        <div className="size-40 animate-pulse rounded-lg bg-muted" />
      )}
      <div className="text-sm text-muted-foreground">
        <p className="mb-1 font-medium text-foreground">
          Naskenujte QR v bankovní aplikaci.
        </p>
        <p className="font-mono text-xs break-all">{iban}</p>
        <p className="mt-1">{formatCzk(amount)}</p>
        <p className="mt-2 text-xs">
          Zpráva: <span className="text-foreground">{message}</span>
        </p>
      </div>
    </div>
  );
}
