// Configuration for Batch Document Summarizer
module.exports = {
  // Folder paths
  docsFolder: './docs',
  summariesFolder: './summaries',
  
  // Ollama settings
  ollamaUrl: 'http://127.0.0.1:11434/api/generate',
  model: 'llama3.2', // Change this to your preferred model (e.g., 'mistral', 'codellama', etc.)
  contextWindow: 8192, // Tokens per request, sent to Ollama as num_ctx. Without it Ollama uses its server default (often 4096) and silently cuts longer prompts

  // Processing settings
  maxSummaryLength: 2000, // Maximum characters for each summary
  maxConcurrency: 1, // Number of documents to process in parallel (start with 1)
  timeout: 600000, // 10 minutes timeout per request (in milliseconds) - a full context window can take minutes on CPU

  // Chunking settings
  chunking: {
    enabled: true, // Split documents that don't fit in the context window
    strategy: 'structure', // 'structure': cut at headings, pages and paragraphs | 'semantic': also detect topic shifts with an embedding model | 'fixed': plain size-based cuts
    maxTokensPerChunk: 4000, // Target chunk size - small local models summarize focused chunks better than very long ones
    minChunkFill: 0.5, // A chunk may end early (down to this fraction of maxTokensPerChunk) to land on a better boundary
    overlap: 0.1, // Fraction of each chunk repeated at the start of the next one, so context carries across cuts
    charsPerToken: 3.5, // Used to estimate token counts - lower it for dense text (numbers, tables, code, non-English)
    maxChunkSummaryLength: 1000, // Maximum length for individual chunk summaries
    // Lines matching these patterns are always treated as section headings (on top of layout-based detection)
    headingPatterns: [
      /^#{1,6}\s+\S/, // Markdown headings
      /^(chapter|section|part|appendix)\s+[\dIVXLC]+\b/i, // "Chapter 3", "Part IV"
      /^\d+(\.\d+)*\.?\s+\p{Lu}[^.!?]*$/u, // Numbered headings like "2.1 Results"
    ],
    semantic: {
      embeddingModel: 'nomic-embed-text', // Install it first: ollama pull nomic-embed-text
      windowSize: 3, // Sentences compared on each side of a candidate boundary
    },
  },
  
  // Model parameters (optional - these are good defaults)
  modelOptions: {
    temperature: 0.7, // Controls randomness (0.0 = deterministic, 1.0 = very random)
    top_p: 0.9, // Controls diversity via nucleus sampling
  },

  // Prompt templates
  prompts: {
    // Prompt for summarizing individual chunks of large documents
    chunkSummary: (maxLength) => `Summarize this text section in maximum ${maxLength} characters. Write in flowing paragraphs, not lists or bullet points. Start directly with the key points, no introductory phrases:

{text}

Summary:`,

    // Prompt for summarizing complete documents (single chunk)
    documentSummary: (maxLength) => `Summarize this text in maximum ${maxLength} characters. Write in flowing paragraphs, not lists or bullet points. Mention the author only if it is explicitly stated in the text - do not assume that the author of the document is the author of the text. Start directly with the key points and main ideas, no introductory phrases like "Here is a summary" or "This document discusses". Write a coherent narrative summary in paragraph form.

{text}

Summary:`,

    // Prompt for creating final summary from multiple chunk summaries
    finalSummary: (maxLength) => `Create a comprehensive summary of the following text sections in maximum ${maxLength} characters. Write in flowing paragraphs, not lists or bullet points. Start directly with the key points and main ideas, no introductory phrases. Write a coherent narrative summary that flows naturally from one topic to the next:

{text}

Summary:`
  }
}; 