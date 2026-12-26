import type { CSSProperties } from "react";

import { observeVisibleAnimation } from "~/lib/visibleAnimation";

const BRANDS = ["codex", "claude", "gemini", "generic"] as const;

type Brand = (typeof BRANDS)[number];

const HANDS_ROW = 7;

/** Sprite sheet rows; `grip` is the point of the cell that sits on the composer edge. */
const POSES = {
  peek: { row: 0, hands: 0, grip: [50, 75] },
  tilt: { row: 1, hands: 0, grip: [50, 75] },
  wave: { row: 2, hands: null, grip: [48, 100] },
  cheer: { row: 3, hands: null, grip: [50, 100] },
  "lean-left": { row: 4, hands: 1, grip: [79, 60] },
  "lean-right": { row: 5, hands: 2, grip: [21, 60] },
  hang: { row: 6, hands: 3, grip: [50, 15.5] },
} as const;

type Pose = keyof typeof POSES;

interface Robot {
  brand: Brand;
  pose: Pose;
  left: string;
  top: string;
  size: number;
  turn: number;
  delay: number;
}

const wobble = (seed: number) => Math.sin(seed * 12.9898);

const crowd = (
  brands: ReadonlyArray<Brand>,
  place: (along: number, index: number) => Omit<Robot, "brand">,
): ReadonlyArray<Robot> =>
  brands.map((brand, index) => ({ brand, ...place((index + 0.5) / brands.length, index) }));

const leaning = (side: "left" | "right", brands: ReadonlyArray<Brand>) =>
  crowd(brands, (along, index) => ({
    pose: `lean-${side}`,
    left: side === "left" ? "0%" : "100%",
    top: `${22 + 68 * along}%`,
    size: 51 + 2 * wobble(index + 2),
    turn: 4 * wobble(index + 5),
    delay: 300 + 100 * index,
  }));

const corner = (
  brand: Brand,
  pose: Pose,
  side: "left" | "right",
  end: "top" | "bottom",
  turn: number,
): Robot => ({
  brand,
  pose,
  left: side === "left" ? "6px" : "calc(100% - 6px)",
  top: end === "top" ? "6px" : "calc(100% - 4px)",
  size: end === "top" ? 58 : 66,
  turn,
  delay: end === "top" ? 300 : 600,
});

const SWARM: ReadonlyArray<Robot> = [
  ...crowd(
    ["gemini", "generic", "claude", "codex", "gemini", "claude", "codex", "gemini", "claude"],
    (along, index) => ({
      pose: index % 2 === 0 ? "wave" : "cheer",
      left: `${8 + 84 * along}%`,
      top: `${3 + 4 * wobble(index + 6)}px`,
      size: 74 + 5 * wobble(index + 1),
      turn: 4 * wobble(index + 4),
      delay: 250 + 50 * ((index * 4) % 9),
    }),
  ),
  ...leaning("left", ["claude", "generic", "codex"]),
  ...leaning("right", ["codex", "gemini", "claude"]),
  corner("codex", "peek", "left", "top", -42),
  corner("claude", "tilt", "right", "top", 42),
  corner("claude", "hang", "left", "bottom", 30),
  corner("codex", "hang", "right", "bottom", -30),
  ...crowd(
    [
      "claude",
      "codex",
      "gemini",
      "generic",
      "claude",
      "codex",
      "generic",
      "gemini",
      "claude",
      "generic",
      "codex",
    ],
    (along, index) => ({
      pose: index % 2 === 0 ? "peek" : "tilt",
      left: `${3 + 94 * along}%`,
      top: "0%",
      size: 62 + 4 * wobble(index),
      turn: 4 * wobble(index + 3),
      delay: 50 * ((index * 3) % 7),
    }),
  ),
  ...crowd(
    [
      "gemini",
      "generic",
      "claude",
      "codex",
      "gemini",
      "claude",
      "generic",
      "codex",
      "claude",
      "gemini",
    ],
    (along, index) => ({
      pose: "hang",
      left: `${4 + 92 * along}%`,
      top: "100%",
      size: 67 + 2 * wobble(index),
      turn: 0,
      delay: 350 + 50 * ((index * 2) % 7),
    }),
  ),
];

const robotKey = ({ pose, left, top }: Robot) => `${pose}/${left}/${top}`;

function RobotSprite({
  robot,
  part,
  column,
  row,
}: {
  robot: Robot;
  part: "body" | "hands";
  column: number;
  row: number;
}) {
  const { grip } = POSES[robot.pose];
  return (
    <div
      data-robot={part}
      data-robot-pose={robot.pose}
      className="absolute aspect-square"
      style={
        {
          left: robot.left,
          top: robot.top,
          width: `calc(${robot.size} * var(--robot-unit))`,
          translate: `${-grip[0]}% ${-grip[1]}%`,
          rotate: `${robot.turn}deg`,
          transformOrigin: `${grip[0]}% ${grip[1]}%`,
          "--robot-cell": `${(column * 100) / (BRANDS.length - 1)}% ${(row * 100) / HANDS_ROW}%`,
          "--robot-delay": `${robot.delay}ms`,
        } as CSSProperties
      }
    >
      <div data-robot-sprite="" className="relative size-full" />
    </div>
  );
}

export function ComposerSwarm({ energized }: { energized: boolean }) {
  return (
    <div
      ref={observeVisibleAnimation}
      aria-hidden="true"
      data-composer-effect="swarm"
      data-energized={energized || undefined}
      className="pointer-events-none absolute inset-0 select-none"
    >
      <div data-robot-layer="bodies" className="absolute inset-0 -z-1">
        {SWARM.map((robot) => (
          <RobotSprite
            key={robotKey(robot)}
            robot={robot}
            part="body"
            column={BRANDS.indexOf(robot.brand)}
            row={POSES[robot.pose].row}
          />
        ))}
      </div>
      <div className="absolute inset-0 z-20">
        {SWARM.map((robot) => {
          const { hands } = POSES[robot.pose];
          return hands === null ? null : (
            <RobotSprite
              key={robotKey(robot)}
              robot={robot}
              part="hands"
              column={hands}
              row={HANDS_ROW}
            />
          );
        })}
      </div>
    </div>
  );
}
