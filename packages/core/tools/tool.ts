import type { z } from "zod";
import type { ToolManifest } from "@lares/protocol";

/**
 * A tool the brain can call. `question` is the spoken confirmation question, in the turn's `language`. After a `final` tool
 * the turn ends, unless nothing has been said in it yet.
 */
export type Tool<Input extends z.ZodObject = z.ZodObject> = ToolManifest & {
    input: Input;
    run: (
        input: z.infer<Input>,
        context: { signal: AbortSignal; turn_id: string },
    ) => Promise<string>;
    question?: (input: z.infer<Input>, language: string) => string;
    final?: boolean;
};

/** Types a tool by its input schema, then erases the schema type so tools fit in one list. */
export const defineTool = <Input extends z.ZodObject>(tool: Tool<Input>): Tool =>
    tool as unknown as Tool;
