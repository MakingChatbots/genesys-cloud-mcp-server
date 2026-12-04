import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { MockedObjectDeep } from "@vitest/spy";
import { beforeEach, describe, expect, test, vi } from "vitest";
import {
  conversationTranscription,
  type ToolDependencies,
} from "./conversationTranscription.js";
import type { TranscriptResponseFormat } from "./TranscriptResponse.js";

describe("Conversation Transcription Tool", () => {
  let toolDeps: MockedObjectDeep<ToolDependencies>;
  let client: Client;
  let toolName: string;

  beforeEach(async () => {
    toolDeps = {
      recordingApi: {
        getConversationRecordings:
          vi.fn<
            ToolDependencies["recordingApi"]["getConversationRecordings"]
          >(),
      },
      speechTextAnalyticsApi: {
        getSpeechandtextanalyticsConversationCommunicationTranscripturl:
          vi.fn<
            ToolDependencies["speechTextAnalyticsApi"]["getSpeechandtextanalyticsConversationCommunicationTranscripturl"]
          >(),
      },
      fetchUrl: vi.fn<ToolDependencies["fetchUrl"]>(),
    };

    const toolDefinition = conversationTranscription(toolDeps);
    toolName = toolDefinition.schema.name;

    const server = new McpServer({ name: "TestServer", version: "test" });
    server.tool(
      toolDefinition.schema.name,
      toolDefinition.schema.description,
      toolDefinition.schema.paramsSchema.shape,
      toolDefinition.schema.annotations,
      toolDefinition.call,
    );

    const [serverTransport, clientTransport] =
      InMemoryTransport.createLinkedPair();

    await server.connect(serverTransport);

    client = new Client({ name: "test-client", version: "1.0.0" });
    await client.connect(clientTransport);
  });

  test("schema describes tool", async () => {
    const tools = await client.listTools();
    expect(tools.tools[0]).toStrictEqual({
      name: "conversation_transcript",
      title: undefined,
      _meta: undefined,
      annotations: { title: "Conversation Transcript" },
      description:
        "Retrieves a structured transcript of the conversation, including speaker labels, utterance timestamps, and sentiment annotations where available. The transcript is formatted as a time-aligned list of utterances attributed to each participant (e.g., customer or agent)",
      execution: { taskSupport: "forbidden" },
      inputSchema: {
        type: "object",
        properties: {
          conversationId: {
            description:
              "The UUID of the conversation to retrieve the transcript for (e.g., 00000000-0000-0000-0000-000000000000)",
            format: "uuid",
            pattern:
              "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$",
            type: "string",
          },
        },
        required: ["conversationId"],

        $schema: "http://json-schema.org/draft-07/schema#",
      },
    });
  });

  test("error from Genesys Cloud's Platform SDK call 1 returned", async () => {
    toolDeps.recordingApi.getConversationRecordings.mockRejectedValue(
      new Error("Test Error Message"),
    );

    await expect(
      client.callTool({
        name: toolName,
        arguments: {
          conversationId: randomUUID(),
        },
      }),
    ).resolves.toStrictEqual({
      isError: true,
      content: [
        {
          type: "text",
          text: JSON.stringify({
            errorMessage: "Failed to retrieve transcript: Test Error Message",
          }),
        },
      ],
    });
  });

  test("error from Genesys Cloud's Platform SDK call 2 returned2", async () => {
    toolDeps.recordingApi.getConversationRecordings.mockResolvedValue([
      {
        sessionId: randomUUID(),
      },
    ]);

    toolDeps.speechTextAnalyticsApi.getSpeechandtextanalyticsConversationCommunicationTranscripturl.mockRejectedValue(
      new Error("Test Error Message"),
    );

    await expect(
      client.callTool({
        name: toolName,
        arguments: {
          conversationId: randomUUID(),
        },
      }),
    ).resolves.toStrictEqual({
      isError: true,
      content: [
        {
          type: "text",
          text: JSON.stringify({
            errorMessage: "Failed to retrieve transcript: Test Error Message",
          }),
        },
      ],
    });
  });

  test("transcript returned", async () => {
    const conversationId = randomUUID();
    const sessionId = randomUUID();

    toolDeps.recordingApi.getConversationRecordings.mockResolvedValue([
      {
        sessionId,
      },
    ]);

    toolDeps.speechTextAnalyticsApi.getSpeechandtextanalyticsConversationCommunicationTranscripturl.mockResolvedValue(
      { url: "https://test.test/transcript" },
    );

    toolDeps.fetchUrl.mockResolvedValue({
      json: vi.fn<() => Promise<TranscriptResponseFormat>>().mockResolvedValue({
        conversationStartTime: new Date("2025-06-06T21:00:00.000Z").getTime(),
        participants: [
          {
            startTimeMs: new Date("2025-06-06T21:00:00.000Z").getTime(),
            endTimeMs: new Date("2025-06-06T21:00:05.000Z").getTime(),
            participantPurpose: "ivr",
          },
          {
            startTimeMs: new Date("2025-06-06T21:00:05.000Z").getTime(),
            endTimeMs: new Date("2025-06-06T21:00:10.000Z").getTime(),
            participantPurpose: "customer",
          },
        ],
        transcripts: [
          {
            phrases: [
              {
                startTimeMs: new Date("2025-06-06T21:00:00.000Z").getTime(),
                participantPurpose: "internal",
                decoratedText: "I'm an IVR",
                phraseIndex: 0,
              },
              {
                startTimeMs: new Date("2025-06-06T21:00:05.000Z").getTime(),
                participantPurpose: "external",
                decoratedText: "I'm a customer",
                phraseIndex: 1,
              },
            ],
            analytics: {
              sentiment: [
                {
                  phraseIndex: 1,
                  sentiment: 1,
                },
              ],
            },
          },
        ],
      }),
    });

    const result = await client.callTool({
      name: toolName,
      arguments: {
        conversationId,
      },
    });

    expect(toolDeps.recordingApi.getConversationRecordings).toBeCalledWith(
      conversationId,
    );

    expect(
      toolDeps.speechTextAnalyticsApi
        .getSpeechandtextanalyticsConversationCommunicationTranscripturl,
    ).toBeCalledWith(conversationId, sessionId);

    expect(toolDeps.fetchUrl).toBeCalledWith("https://test.test/transcript");

    expect(result).toStrictEqual({
      content: [
        {
          text: JSON.stringify([
            {
              time: "00:00",
              who: "IVR",
              sentiment: "",
              utterance: "I'm an IVR",
            },
            {
              time: "00:05",
              who: "customer",
              sentiment: "Positive",
              utterance: "I'm a customer",
            },
          ]),
          type: "text",
        },
      ],
    });
  });
  describe("conversation with several recording legs", () => {
    const notFoundError = (sessionId: string) => ({
      message: `Object with id org/conversation/${sessionId}-transcripts could not be found`,
      code: "resource.not.found",
      status: 404,
    });

    const trunkTranscript: TranscriptResponseFormat = {
      conversationStartTime: new Date("2025-06-06T21:00:00.000Z").getTime(),
      participants: [],
      transcripts: [
        {
          phrases: [
            {
              startTimeMs: new Date("2025-06-06T21:00:05.000Z").getTime(),
              participantPurpose: "external",
              decoratedText: "Hello from the trunk leg",
              phraseIndex: 0,
            },
          ],
        },
      ],
    };

    const getTranscriptUrl = () =>
      toolDeps.speechTextAnalyticsApi
        .getSpeechandtextanalyticsConversationCommunicationTranscripturl;

    test("leg without a transcript is skipped and the other leg's transcript returned", async () => {
      const conversationId = randomUUID();
      const stationSessionId = randomUUID();
      const trunkSessionId = randomUUID();

      toolDeps.recordingApi.getConversationRecordings.mockResolvedValue([
        { sessionId: stationSessionId },
        { sessionId: trunkSessionId },
      ]);
      getTranscriptUrl().mockImplementation(
        async (_conversationId, sessionId) => {
          if (sessionId === stationSessionId) {
            throw notFoundError(stationSessionId);
          }
          return { url: "https://test.test/trunk-transcript" };
        },
      );
      toolDeps.fetchUrl.mockResolvedValue({
        json: vi
          .fn<() => Promise<TranscriptResponseFormat>>()
          .mockResolvedValue(trunkTranscript),
      });

      const result = await client.callTool({
        name: toolName,
        arguments: { conversationId },
      });

      expect(getTranscriptUrl()).toHaveBeenCalledWith(
        conversationId,
        stationSessionId,
      );
      expect(getTranscriptUrl()).toHaveBeenCalledWith(
        conversationId,
        trunkSessionId,
      );
      expect(toolDeps.fetchUrl).toHaveBeenCalledOnce();
      expect(result).toStrictEqual({
        content: [
          {
            type: "text",
            text: JSON.stringify([
              {
                time: "00:05",
                who: "Customer",
                sentiment: "",
                utterance: "Hello from the trunk leg",
              },
            ]),
          },
        ],
      });
    });

    test("leg without a transcript URL is skipped and the other leg's transcript returned", async () => {
      const firstSessionId = randomUUID();

      toolDeps.recordingApi.getConversationRecordings.mockResolvedValue([
        { sessionId: firstSessionId },
        { sessionId: randomUUID() },
      ]);
      getTranscriptUrl().mockImplementation(
        async (_conversationId, sessionId) =>
          sessionId === firstSessionId
            ? {}
            : { url: "https://test.test/trunk-transcript" },
      );
      toolDeps.fetchUrl.mockResolvedValue({
        json: vi
          .fn<() => Promise<TranscriptResponseFormat>>()
          .mockResolvedValue(trunkTranscript),
      });

      const result = await client.callTool({
        name: toolName,
        arguments: { conversationId: randomUUID() },
      });

      expect(result.isError).toBeUndefined();
      expect(toolDeps.fetchUrl).toHaveBeenCalledWith(
        "https://test.test/trunk-transcript",
      );
    });

    test("error returned when no leg has a transcript", async () => {
      const firstSessionId = randomUUID();

      toolDeps.recordingApi.getConversationRecordings.mockResolvedValue([
        { sessionId: firstSessionId },
        { sessionId: randomUUID() },
      ]);
      getTranscriptUrl().mockImplementation(
        async (_conversationId, sessionId) => {
          throw notFoundError(sessionId);
        },
      );

      await expect(
        client.callTool({
          name: toolName,
          arguments: { conversationId: randomUUID() },
        }),
      ).resolves.toStrictEqual({
        isError: true,
        content: [
          {
            type: "text",
            text: JSON.stringify({
              errorMessage: `Failed to retrieve transcript: ${JSON.stringify(notFoundError(firstSessionId))}`,
            }),
          },
        ],
      });
      expect(getTranscriptUrl()).toHaveBeenCalledTimes(2);
      expect(toolDeps.fetchUrl).not.toHaveBeenCalled();
    });

    test("error returned when no leg gives a transcript URL", async () => {
      toolDeps.recordingApi.getConversationRecordings.mockResolvedValue([
        { sessionId: randomUUID() },
        { sessionId: randomUUID() },
      ]);
      getTranscriptUrl().mockResolvedValue({});

      await expect(
        client.callTool({
          name: toolName,
          arguments: { conversationId: randomUUID() },
        }),
      ).resolves.toStrictEqual({
        isError: true,
        content: [
          {
            type: "text",
            text: JSON.stringify({
              errorMessage:
                "URL for transcript was not provided for conversation",
            }),
          },
        ],
      });
    });

    test("error other than not found is returned without trying later legs", async () => {
      toolDeps.recordingApi.getConversationRecordings.mockResolvedValue([
        { sessionId: randomUUID() },
        { sessionId: randomUUID() },
      ]);
      getTranscriptUrl().mockRejectedValue({
        message: "Not authorized",
        code: "not.authorized",
        status: 403,
      });

      await expect(
        client.callTool({
          name: toolName,
          arguments: { conversationId: randomUUID() },
        }),
      ).resolves.toStrictEqual({
        isError: true,
        content: [
          {
            type: "text",
            text: JSON.stringify({
              errorMessage:
                "Failed to retrieve transcript: Unauthorised access. Please check API credentials or permissions",
            }),
          },
        ],
      });
      expect(getTranscriptUrl()).toHaveBeenCalledOnce();
    });
  });
});
