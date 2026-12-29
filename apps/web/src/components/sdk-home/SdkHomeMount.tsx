"use client";

import { useEffect, useRef } from "react";

import { mountSdkHome } from "./behavior";

/** Attaches the shared behavior to the server-rendered page around it. */
export function SdkHomeMount() {
  const marker = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    const root = marker.current?.closest<HTMLElement>("[data-sdk]");

    return root ? mountSdkHome(root) : undefined;
  }, []);

  return <span ref={marker} hidden />;
}
