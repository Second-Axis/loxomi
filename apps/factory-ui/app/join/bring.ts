import type { ComponentType } from "react";
import type { Joined } from "../../lib/team/types";
import Bring from "../bring/bring-agents";

/** "Bring your agents" on the screen after the code. null: that choice isn't offered, and joining opens the project. */
export const BringAgents: ComponentType<{ joined: Joined; onDone: () => void }> | null = Bring;
