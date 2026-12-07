"use client";

import { usePathname, useRouter } from "next/navigation";
import { config } from "@/lib/config";
import { useEffect, useRef, useTransition, type ReactNode } from "react";

/**
 * Phrases' search form (DESIGN §6): results follow what you type and the filters apply on change.
 * Still a plain GET form, so Enter (or no JS) submits it. A pinyin IME's composition only searches
 * once committed.
 */
export function PhraseSearch({ children }: { children: ReactNode }) {
  const router = useRouter();
  const pathname = usePathname();
  const form = useRef<HTMLFormElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const composing = useRef(false);
  const [pending, startTransition] = useTransition();

  useEffect(() => () => clearTimeout(timer.current), []);

  const search = () => {
    clearTimeout(timer.current);
    if (!form.current) return;
    const params = new URLSearchParams();
    for (const [k, v] of new FormData(form.current)) {
      if (typeof v === "string" && v.trim()) params.set(k, v.trim());
    }
    const qs = params.toString();
    startTransition(() => router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false }));
  };

  return (
    <form
      ref={form}
      className="flex flex-col gap-2"
      role="search"
      aria-busy={pending}
      data-pending={pending ? "" : undefined}
      onSubmit={(e) => {
        e.preventDefault();
        search();
      }}
      onInput={(e) => {
        if (composing.current) return;
        if ((e.target as HTMLElement).tagName === "SELECT") return search();
        clearTimeout(timer.current);
        timer.current = setTimeout(search, config.phrase.searchDebounceMs);
      }}
      onCompositionStart={() => {
        composing.current = true;
      }}
      onCompositionEnd={() => {
        composing.current = false;
        clearTimeout(timer.current);
        timer.current = setTimeout(search, config.phrase.searchDebounceMs);
      }}
    >
      {children}
    </form>
  );
}
