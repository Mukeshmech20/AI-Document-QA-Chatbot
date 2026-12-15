/** Error that is safe to show to the client (see middleware/errors.js). */
export const fail = (status, message) => Object.assign(new Error(message), { status, expose: true });
