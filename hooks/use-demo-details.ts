"use client";

import { useSyncExternalStore } from "react";

const STORAGE_KEY = "followup-show-technical-details";
const CHANGE_EVENT = "followup-demo-details-change";

function subscribe(onChange: () => void): () => void {
  window.addEventListener("storage", onChange);
  window.addEventListener(CHANGE_EVENT, onChange);
  return () => {
    window.removeEventListener("storage", onChange);
    window.removeEventListener(CHANGE_EVENT, onChange);
  };
}

function getSnapshot(): boolean {
  try {
    return window.localStorage.getItem(STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

/** Toggle simulation/technical detail across the workspace views. */
export function setDemoDetails(enabled: boolean): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, enabled ? "1" : "0");
  } catch {
    // storage unavailable — the toggle still fires for this tab via the event.
  }
  window.dispatchEvent(new Event(CHANGE_EVENT));
}

/**
 * Whether the workspace should show simulation/technical detail (raw event
 * codes, virtual + real timestamps, classifier confidence, simulator hints).
 * Defaults to false so the product view stays clean; toggled from Demo controls.
 */
export function useDemoDetails(): boolean {
  return useSyncExternalStore(subscribe, getSnapshot, () => false);
}
