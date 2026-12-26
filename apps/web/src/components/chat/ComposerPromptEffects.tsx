import { useEffect, useRef } from "react";

import { useMediaQuery } from "~/hooks/useMediaQuery";
import { FLAME_BLEED, startComposerFlames } from "./composerFlames";
import { detectComposerPromptEffects } from "./composerPromptEffects.logic";
import { ComposerSwarm } from "./ComposerSwarm";
import "./composerPromptEffects.css";

function ComposerFlames({ dark }: { dark: boolean }) {
  const animated = !useMediaQuery("(prefers-reduced-motion: reduce)");
  const hostRef = useRef<HTMLDivElement>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- runs the WebGL flame canvas for as long as the effect is mounted
  useEffect(() => startComposerFlames(hostRef.current!, { dark, animated }), [dark, animated]);

  return (
    <div
      aria-hidden="true"
      data-composer-effect="megacook"
      className="pointer-events-none absolute inset-0 -z-1 rounded-2xl select-none"
    >
      <div
        ref={hostRef}
        className="absolute"
        style={{
          top: -FLAME_BLEED.top,
          bottom: -FLAME_BLEED.bottom,
          left: -FLAME_BLEED.side,
          right: -FLAME_BLEED.side,
        }}
      />
    </div>
  );
}

export function ComposerPromptEffects({ prompt, dark }: { prompt: string; dark: boolean }) {
  const { megacook, swarm } = detectComposerPromptEffects(prompt);
  return (
    <>
      {megacook ? <ComposerFlames dark={dark} /> : null}
      {swarm ? <ComposerSwarm energized={megacook} /> : null}
    </>
  );
}
