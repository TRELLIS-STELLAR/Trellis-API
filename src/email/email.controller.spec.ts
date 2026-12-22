import { EmailController } from "./email.controller";

describe("EmailController", () => {
  const emailService = {
    sendEmail: jest.fn(),
    sendBulk: jest.fn(),
    getDeliveryStatus: jest.fn(),
    retryFailed: jest.fn(),
    unsubscribe: jest.fn(),
    getTemplates: jest.fn(),
    createTemplate: jest.fn(),
  };
  const controller = new EmailController(emailService as any);

  beforeEach(() => jest.clearAllMocks());

  it("wraps a sent email in the public response contract", async () => {
    emailService.sendEmail.mockResolvedValue({ id: "email-1" });
    await expect(controller.sendEmail({} as any)).resolves.toEqual({
      success: true,
      emailLog: { id: "email-1" },
    });
  });

  it("returns bulk count and logs", async () => {
    emailService.sendBulk.mockResolvedValue([{ id: "1" }, { id: "2" }]);
    await expect(controller.sendBulkEmail({} as any)).resolves.toEqual({
      success: true,
      count: 2,
      emailLogs: [{ id: "1" }, { id: "2" }],
    });
  });

  it("delegates status, retry, unsubscribe, templates, and creation", async () => {
    emailService.getDeliveryStatus.mockResolvedValue({ id: "email-1" });
    emailService.retryFailed.mockResolvedValue({ id: "email-1", retried: true });
    emailService.unsubscribe.mockResolvedValue({ unsubscribed: true });
    emailService.getTemplates.mockResolvedValue([{ name: "welcome" }]);
    emailService.createTemplate.mockResolvedValue({ name: "receipt" });

    await expect(controller.getStatus("email-1")).resolves.toEqual({
      success: true,
      emailLog: { id: "email-1" },
    });
    await expect(controller.retryFailed("email-1")).resolves.toEqual({
      success: true,
      emailLog: { id: "email-1", retried: true },
    });
    await expect(controller.unsubscribe("a@example.com")).resolves.toEqual({
      unsubscribed: true,
    });
    await expect(controller.getTemplates()).resolves.toEqual({
      success: true,
      templates: [{ name: "welcome" }],
    });
    await expect(controller.createTemplate({} as any)).resolves.toEqual({
      success: true,
      template: { name: "receipt" },
    });
  });

  it("propagates service failures to Nest's exception layer", async () => {
    const failure = new Error("provider unavailable");
    emailService.sendEmail.mockRejectedValue(failure);
    await expect(controller.sendEmail({} as any)).rejects.toBe(failure);
  });
});
