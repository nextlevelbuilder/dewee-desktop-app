/** Marks that set or end a text direction: in a name they could reach the words around it. */
const DIRECTION_MARKS = /[\u202a-\u202e\u2066-\u2069]/g;

/**
 * A name to put inside a plain sentence (a label, a live region), set apart with Unicode isolates
 * so that a right-to-left name does not reorder the words around it. In markup of its own, `<bdi>`
 * does the same.
 */
export const isolatedName = (name: string): string => `\u2068${name.replace(DIRECTION_MARKS, "")}\u2069`;
