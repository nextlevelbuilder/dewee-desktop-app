import { createContext } from "react";
import type { SetupAnswering } from "./use-setup-actions";

/**
 * Answering the setup cards of the conversation on screen; null where they are only shown, and
 * "sign-in" where they are only shown because the sign-in lacks the permission.
 */
export const SetupAnsweringContext = createContext<SetupAnswering | "sign-in" | null>(null);
