import type { WorkflowEvent, WorkflowStep } from "cloudflare:workers";
import type { CoreEnv } from "../env.js";
import type { PipelineResult, TaskParams, TaskResult } from "./types.js";
import { TaskWorkflow, type TaskStep } from "./workflow.js";

/**
 * The default task workflow: one step on the host's step agent, fed the
 * message. Which agent and how long a wait lasts travel in the params, so
 * every tenant in one Worker shares one binding of this class.
 */
export class OneStepWorkflow<
  Env extends Cloudflare.Env & CoreEnv = Cloudflare.Env & CoreEnv
> extends TaskWorkflow<Env> {
  override run(
    event: WorkflowEvent<TaskParams>,
    step: WorkflowStep
  ): Promise<TaskResult> {
    return super.run(event, step);
  }

  protected async pipeline(
    event: WorkflowEvent<TaskParams>,
    step: TaskStep
  ): Promise<PipelineResult> {
    const params = event.payload;
    const reply = await step.agent("main", {
      agent: params.stepAgentBinding,
      input: params.text,
      reconcile: params.reconcile
    });
    return { reply };
  }
}
