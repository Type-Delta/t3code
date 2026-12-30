/** Marks a backend started by `t3 gateway run-backend`. */
export const GATEWAY_BACKEND_ARGUMENTS = ["gateway", "run-backend"] as const;

export const isGatewayBackendArguments = (arguments_: ReadonlyArray<string>): boolean =>
  GATEWAY_BACKEND_ARGUMENTS.every((argument) => arguments_.includes(argument));
