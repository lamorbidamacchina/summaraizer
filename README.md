# SummarAIzer

A Node.js application that uses Ollama API to automatically generate summaries for large quantities of PDF and TXT documents. The script processes documents sequentially (or in parallel), extracts text from PDFs and TXTs, and creates concise summaries using your local Ollama instance. Prompts are customizable.

## Features

- ✅ **Multi-Format Support**: Processes both PDF and TXT documents
- ✅ **Sequential Processing**: Processes one document at a time by default
- ✅ **Parallel Processing**: Configurable concurrency for faster processing
- ✅ **Resume Capability**: Continues from where it left off if interrupted
- ✅ **Progress Tracking**: Saves progress to avoid reprocessing completed files
- ✅ **Timeout Handling**: Configurable timeouts to prevent hanging
- ✅ **Error Recovery**: Graceful error handling and logging
- ✅ **Large Scale**: Designed to handle thousands of documents
- ✅ **Structure-Aware Chunking**: Splits large documents at section headings, page breaks and paragraphs instead of arbitrary positions
- ✅ **Semantic Chunking** (optional): Uses an Ollama embedding model to cut where the topic changes
- ✅ **Hierarchical Summaries**: Condenses chunk summaries in rounds when there are too many for a single request
- ✅ **Context Window Aware**: Sets the model's context window explicitly and sizes every request to fit it, so no text is silently dropped
- ✅ **Comprehensive Logging**: All operations are logged to `processing.log` with timestamps

## Prerequisites

1. **Node.js** (v14 or higher)
2. **Ollama** installed and running locally
3. A language model pulled in Ollama (e.g., `llama3.2`, `mistral`, `codellama`)
4. Optional, for semantic chunking: an embedding model pulled in Ollama (e.g., `nomic-embed-text`)

## Installation

1. Install dependencies:
```bash
npm install
```

2. Make sure Ollama is running:
```bash
ollama serve
```

3. Pull a model (if you haven't already):
```bash
ollama pull llama3.2
```

4. (Optional) Pull an embedding model to use the `semantic` chunking strategy:
```bash
ollama pull nomic-embed-text
```

## Usage

### Basic Usage

1. Place your PDF and TXT files in the `docs/` folder
2. Run the script:
```bash
npm start
```

3. Summaries will be saved in the `summaries/` folder with the same name as the original file but with `.txt` extension

### Configuration

Edit `config.js` to customize the behavior:

```javascript
module.exports = {
  // Change the model to your preferred one
  model: 'llama3.2', // or 'mistral', 'codellama', etc.

  // Tokens the model can see per request (sent to Ollama as num_ctx)
  contextWindow: 8192,

  // Adjust concurrency for parallel processing
  maxConcurrency: 1, // Increase to 2, 3, etc. for parallel processing

  // Adjust timeout if needed
  timeout: 600000, // 10 minutes in milliseconds

  // Change summary length limit
  maxSummaryLength: 2000, // Maximum characters per summary

  // Chunking settings for large documents
  chunking: {
    enabled: true, // Split documents that don't fit in the context window
    strategy: 'structure', // 'structure', 'semantic' or 'fixed'
    maxTokensPerChunk: 4000, // Target chunk size
    minChunkFill: 0.5, // How full a chunk must be before it may end at a boundary
    overlap: 0.1, // Fraction of each chunk repeated at the start of the next one
    charsPerToken: 3.5, // Characters per token, used to estimate sizes
    maxChunkSummaryLength: 1000, // Max length for chunk summaries
    headingPatterns: [ /* regular expressions for section headings */ ],
    semantic: {
      embeddingModel: 'nomic-embed-text', // Used by the 'semantic' strategy
      windowSize: 3, // Sentences compared on each side of a boundary
    },
  },

  // Customize prompts for different summarization scenarios
  prompts: {
    // Prompt for individual chunks of large documents
    chunkSummary: (maxLength) => `Summarize this text section in maximum ${maxLength} characters...`,
    
    // Prompt for complete documents (single chunk)
    documentSummary: (maxLength) => `Summarize this text in maximum ${maxLength} characters...`,
    
    // Prompt for final summary from multiple chunks
    finalSummary: (maxLength) => `Create a comprehensive summary of the following text sections...`
  }
};
```

### Parallel Processing

To process multiple documents in parallel, change `maxConcurrency` in `config.js`:

```javascript
maxConcurrency: 3, // Process 3 documents simultaneously
```

**Note**: Start with 1 and gradually increase based on your system's performance and Ollama's capabilities.

### Chunking for Large Documents

Documents that don't fit in the model's context window are summarized in stages:

1. **Size Detection**: Estimates the document's tokens; if it fits in `contextWindow` (together with the prompt and room for the answer), it is summarized in a single pass
2. **Chunking**: Otherwise, splits it into chunks of up to `maxTokensPerChunk` tokens using the configured strategy
3. **Chunk Summarization**: Generates a summary for each chunk (max 1000 characters each)
4. **Condensing**: If the chunk summaries are too long for one request, summarizes equal-sized groups of consecutive summaries, for as many rounds as needed
5. **Final Summary**: Combines the remaining summaries into a comprehensive final summary

Why not send huge chunks? Ollama silently drops the beginning of any prompt longer than its context window (often just 4096 tokens unless `num_ctx` is set), and small local models tend to summarize focused chunks of a few thousand tokens far better than very long inputs.

#### Chunking Strategies

The strategies build on the findings of NVIDIA's [chunking strategy study](https://developer.nvidia.com/blog/finding-the-best-chunking-strategy-for-accurate-ai-responses/): chunks that follow the document's own structure (pages, sections) gave the most consistent results, moderate chunk sizes beat very small or very large ones, and a small overlap helps keep context across cuts. The study measured retrieval (RAG); here the same ideas are applied to summarization, with no retrieval involved.

| Strategy | How chunks are cut | Requirements |
|----------|--------------------|--------------|
| `structure` (default) | Each chunk is filled up to the size limit and ends at the strongest nearby boundary: section heading > page break > paragraph > sentence | None |
| `semantic` | Like `structure`, but boundaries where the topic changes (measured with sentence embeddings) score higher | An Ollama embedding model |
| `fixed` | Each chunk is filled as far as possible and cut at the last sentence that fits (the previous behavior, useful as a baseline) | None |

How boundaries are found:
- **Headings**: Markdown `#` lines, lines matching `headingPatterns`, and short capitalized lines without final punctuation that are followed by body text
- **Paragraphs**: Blank lines, or (in PDFs, where every visual line ends with a line break) short lines that end a sentence
- **Pages**: Page breaks in PDFs, form feeds in TXT files
- Page numbers and running headers/footers are ignored when looking for boundaries

A chunk may end early, once it is at least `minChunkFill` full, if that lets it end at a stronger boundary. Each chunk also starts with the last `overlap` fraction of the previous chunk, unless it begins a new section.

If the embedding model isn't installed, the `semantic` strategy logs a warning and falls back to `structure`. For documents that aren't in English, a multilingual embedding model such as `bge-m3` is a better choice.

**Chunking Configuration:**
- `enabled`: Turn chunking on/off (without chunking, documents longer than the context window are truncated)
- `strategy`: `'structure'`, `'semantic'` or `'fixed'`
- `maxTokensPerChunk`: Target chunk size in tokens (automatically capped to fit `contextWindow`)
- `minChunkFill`: How full a chunk must be before it may end at a boundary (0.5 = half full)
- `overlap`: Fraction of each chunk repeated at the start of the next one
- `charsPerToken`: Characters per token used to estimate sizes; lower it for dense text such as tables, numbers, code or non-English languages
- `maxChunkSummaryLength`: Maximum length for individual chunk summaries
- `headingPatterns`: Regular expressions for lines that are always section headings
- `semantic.embeddingModel`: Ollama embedding model used by the `semantic` strategy
- `semantic.windowSize`: Number of sentences compared on each side of a boundary

**Context Window and Speed:**
`contextWindow` is sent to Ollama as `num_ctx`. A larger window lets bigger documents be summarized in a single pass, but uses more memory and makes each request slower, especially without a GPU. Every part of a document is read by the model, so processing time grows with document length: on a CPU-only machine a single 4000-token chunk can take a couple of minutes.

### Prompt Customization

You can customize the prompts used for summarization by editing the `prompts` section in `config.js`. Each prompt is a function that takes a `maxLength` parameter and returns the prompt template with `{text}` as a placeholder for the content to summarize.

**Available Prompts:**
- `chunkSummary`: Used for individual chunks of large documents (shorter, focused summaries)
- `documentSummary`: Used for complete documents processed as single chunks (includes author handling)
- `finalSummary`: Used to combine chunk summaries into the final summary, and to condense groups of chunk summaries when there are too many for one request

**Example Customization:**
```javascript
prompts: {
  // Make chunk summaries more concise
  chunkSummary: (maxLength) => `Provide a brief summary in ${maxLength} characters: {text}`,
  
  // Add specific instructions for document summaries
  documentSummary: (maxLength) => `Summarize this document in ${maxLength} characters. Focus on main arguments and conclusions: {text}`,
  
  // Customize final summary style
  finalSummary: (maxLength) => `Synthesize these summaries into a coherent narrative in ${maxLength} characters: {text}`
}
```

## File Structure

```
batch-summaries/
├── docs/           # Place your PDF and TXT files here
├── summaries/      # Generated summaries (auto-created)
├── config.js       # Configuration settings
├── index.js        # Main script
├── chunking.js     # Chunking strategies for large documents
├── processing.log  # Detailed processing log with timestamps (auto-created)
└── package.json
```

## How It Works

1. **Discovery**: Scans the `docs/` folder for PDF and TXT files
2. **Summary Check**: Checks which files are missing summaries in the `summaries/` folder
3. **Text Extraction**: Extracts the text of each page of the documents that need processing (PDFs using pdf-parse, TXTs using direct file reading)
4. **Size Assessment**: Estimates the document's tokens and checks whether it fits in the context window
5. **Chunking** (if needed): Splits large documents into chunks with the configured strategy
6. **API Call**: Sends text/chunks to Ollama API for summarization
7. **Final Summary**: Condenses and combines chunk summaries if chunking was used
8. **Save**: Saves the summary with the same name as the original file but with .txt extension
9. **Logging**: All operations are logged to `processing.log` with timestamps for debugging and monitoring

## Reprocessing Files

To reprocess a file, simply delete its summary file from the `summaries/` folder. The script will automatically detect the missing summary and reprocess the original document on the next run.

**Example:**
```bash
# Delete a summary to reprocess
rm summaries/document1.txt

# Run the script - it will reprocess document1.pdf or document1.txt
npm start
```

## Logging

The script maintains a detailed log file (`processing.log`) that records all operations with timestamps. This log file is useful for:

- **Debugging**: Track down issues with specific documents
- **Monitoring**: See processing progress and timing
- **Audit Trail**: Keep a record of all processing activities
- **Performance Analysis**: Monitor processing times and identify bottlenecks

The log file is automatically created in the project root and contains entries like:
```
[2024-01-15T10:30:45.123Z] 🚀 Starting Batch Document Summarizer
[2024-01-15T10:30:45.124Z] 📁 Docs folder: ./docs
[2024-01-15T10:30:45.125Z] Processing: document1.pdf
[2024-01-15T10:30:46.234Z] ✓ Completed: document1.pdf
```

## Error Handling

- **Connection Errors**: If Ollama isn't running, the script will inform you
- **Timeout Errors**: If a document is too large or Ollama is slow, the script will timeout and continue with the next document
- **File Reading Errors**: If a PDF or TXT file can't be read, it will be skipped
- **Context Window Errors**: Requests are sized to fit `contextWindow`, and a warning is logged if Ollama reports reading far fewer tokens than were sent (a sign of truncation)
- **Graceful Shutdown**: Press Ctrl+C to stop the script safely - it will save progress

## Troubleshooting

### Ollama Connection Issues
- Make sure Ollama is running: `ollama serve`
- Check if the model is pulled: `ollama list`
- Verify the API endpoint in `config.js`

### Performance Issues
- Start with `maxConcurrency: 1`
- Increase timeout if documents are large
- Consider using a faster model
- Adjust chunking settings for better performance

### Memory Issues
- Reduce `maxConcurrency` if you encounter memory problems
- Process documents in smaller batches
- Reduce `contextWindow` if needed (the model's memory use grows with it)

### Large Document Issues
- If summaries miss important details, lower `maxTokensPerChunk` or raise `maxChunkSummaryLength`
- If the log warns that the input was probably truncated, lower `charsPerToken` or raise `contextWindow`
- If chunks are cut in odd places, try the `semantic` strategy or add your documents' heading styles to `headingPatterns`
- If requests time out, raise `timeout` or lower `contextWindow`
- Monitor chunk summaries to ensure quality

## Example Output

```
🚀 Starting Batch Document Summarizer
📁 Docs folder: ./docs
📝 Summaries folder: ./summaries
🤖 Model: llama3.2
⚡ Concurrency: 1
⏱️  Timeout: 600s per request
📏 Max summary length: 2000 characters
🧠 Context window: 8192 tokens
✂️  Chunking: structure strategy, up to 4000 tokens per chunk
📄 Supported formats: PDF, TXT

📄 Found 6 document files to process
🔄 6 files need processing

Processing: document1.pdf
Extracting text from document1.pdf...
Text extracted (15420 characters, 6 pages)
Generating summary for document1.pdf...
📄 Document size: 15420 characters (~4406 tokens) - processing as single chunk
Summary saved: ./summaries/document1.txt (1876 characters)
✓ Completed: document1.pdf

Processing: sample.txt
Extracting text from sample.txt...
Text extracted (1250 characters)
Generating summary for sample.txt...
📄 Document size: 1250 characters (~358 tokens) - processing as single chunk
Summary saved: ./summaries/sample.txt (856 characters)
✓ Completed: sample.txt

Processing: large_document.pdf
Extracting text from large_document.pdf...
Text extracted (425663 characters, 130 pages)
Generating summary for large_document.pdf...
📄 Document size: 425663 characters (~121618 tokens) - splitting into chunks
📋 Split into 38 chunks (~3400 tokens each; cut at: 21 section, 9 page, 7 paragraph)
📝 Summarizing chunk 1/38 (11903 characters)...
📝 Summarizing chunk 2/38 (12344 characters)...
...
📝 Summarizing chunk 38/38 (8120 characters)...
🔄 Condensing 38 summaries into 2 (round 1)...
🔄 Generating final summary from 2 summaries...
Summary saved: ./summaries/large_document.txt (1987 characters)
✓ Completed: large_document.pdf
```

## License

MIT License - feel free to modify and use as needed. 