import { createContext } from "react";
import type { SetupAnswering } from "./use-setup-actions";

/** Answering the setup cards of the conversation on screen; null where they are only shown. */
export const SetupAnsweringContext = createContext<SetupAnswering | null>(null);
