const fs = require('fs-extra');
const path = require('path');
const pdfParse = require('pdf-parse');
const axios = require('axios');
const CONFIG = require('./config');
const { chunkDocument, groupByTokens, estimateTokens } = require('./chunking');

class BatchSummarizer {
  constructor() {
    this.startTime = null;
    this.logFile = './processing.log';
    this.semanticUnavailable = false;
  }

  // Simple logging function
  log(message) {
    const timestamp = new Date().toISOString();
    const logMessage = `[${timestamp}] ${message}`;
    console.log(message);
    
    // Also write to log file
    fs.appendFileSync(this.logFile, logMessage + '\n');
  }

  async getDocumentFiles() {
    try {
      const files = await fs.readdir(CONFIG.docsFolder);
      return files.filter(file => {
        const lowerFile = file.toLowerCase();
        return lowerFile.endsWith('.pdf') || lowerFile.endsWith('.txt');
      });
    } catch (error) {
      this.log(`Error reading docs folder: ${error.message}`);
      return [];
    }
  }

  // Returns the text of each page (TXT files are split on form feeds, which usually gives a single page)
  async extractPagesFromDocument(filePath) {
    try {
      const fileExtension = path.extname(filePath).toLowerCase();

      if (fileExtension === '.pdf') {
        // Extract text from PDF using pdf-parse, collecting each page separately
        const dataBuffer = await fs.readFile(filePath);
        const pages = [];
        await pdfParse(dataBuffer, {
          pagerender: async (pageData) => {
            const text = await this.renderPdfPage(pageData);
            pages.push(text);
            return text;
          }
        });
        return pages;
      } else if (fileExtension === '.txt') {
        // Extract text from TXT file using simple file reading
        const text = await fs.readFile(filePath, 'utf8');
        return text.split('\f');
      } else {
        throw new Error(`Unsupported file type: ${fileExtension}`);
      }
    } catch (error) {
      this.log(`Error extracting text from ${filePath}: ${error.message}`);
      return null;
    }
  }

  // Same layout as pdf-parse's default page renderer: a line break whenever the vertical position changes
  async renderPdfPage(pageData) {
    const textContent = await pageData.getTextContent({ normalizeWhitespace: false, disableCombineTextItems: false });
    let lastY;
    let text = '';
    for (const item of textContent.items) {
      text += (lastY === item.transform[5] || !lastY) ? item.str : '\n' + item.str;
      lastY = item.transform[5];
    }
    return text;
  }

  // Fills a prompt template (a replacer function keeps "$&"-style sequences in the document text from being expanded)
  buildPrompt(promptTemplate, maxLength, text) {
    return promptTemplate(maxLength).replace('{text}', () => text);
  }

  // Tokens of text that fit in one request: the context window minus the prompt instructions and room for the answer
  textBudget(promptTemplate, maxLength) {
    const { charsPerToken } = CONFIG.chunking;
    const instructionTokens = estimateTokens(this.buildPrompt(promptTemplate, maxLength, ''), charsPerToken);
    const answerTokens = Math.ceil((2 * maxLength) / charsPerToken); // models often overshoot the requested length
    return CONFIG.contextWindow - instructionTokens - answerTokens;
  }

  async callOllama(prompt) {
    try {
      const response = await axios.post(CONFIG.ollamaUrl, {
        model: CONFIG.model,
        prompt: prompt,
        stream: false,
        options: { ...CONFIG.modelOptions, num_ctx: CONFIG.contextWindow }
      }, {
        timeout: CONFIG.timeout,
        headers: {
          'Content-Type': 'application/json'
        }
      });

      if (!response.data || !response.data.response) {
        throw new Error('Invalid response from Ollama API');
      }

      // Ollama silently drops the start of prompts longer than num_ctx: far fewer evaluated tokens than expected gives it away
      const expectedTokens = estimateTokens(prompt, CONFIG.chunking.charsPerToken);
      const evaluatedTokens = response.data.prompt_eval_count;
      if (evaluatedTokens > 32 && evaluatedTokens < expectedTokens / 2) {
        this.log(`⚠️  Ollama only read ${evaluatedTokens} of ~${expectedTokens} prompt tokens - the input was probably truncated. Increase contextWindow or lower chunking.charsPerToken`);
      }

      return response.data.response.trim();
    } catch (error) {
      if (error.code === 'ECONNREFUSED') {
        throw new Error('Ollama is not running. Please start Ollama first.');
      }
      if (error.code === 'ETIMEDOUT' || error.message.includes('timeout')) {
        throw new Error('Request timed out. The document might be too large or Ollama is slow.');
      }
      throw new Error(`API Error: ${error.message}`);
    }
  }

  async generateSummary(text, isChunkSummary = false) {
    const maxLength = isChunkSummary ?
      CONFIG.chunking.maxChunkSummaryLength : // Shorter summaries for chunks
      CONFIG.maxSummaryLength;

    const promptTemplate = isChunkSummary ?
      CONFIG.prompts.chunkSummary :
      CONFIG.prompts.documentSummary;

    const summary = await this.callOllama(this.buildPrompt(promptTemplate, maxLength, text));

    // Post-process to remove any remaining lists or bullet points
    return isChunkSummary ? summary : this.cleanSummaryFormat(summary);
  }

  // Clean summary format to remove lists and bullet points
  cleanSummaryFormat(summary) {
    // Remove bullet points and list markers
    let cleaned = summary
      .replace(/^\s*[\*\-•]\s*/gm, '') // Remove bullet points at start of lines
      .replace(/^\s*\d+\.\s*/gm, '') // Remove numbered lists
      .replace(/^\s*[a-z]\)\s*/gm, '') // Remove lettered lists
      .replace(/\*\*/g, '') // Remove bold markers
      .replace(/\n\s*\n/g, '\n\n') // Clean up multiple newlines
      .trim();
    
    // Split into sentences and rejoin as paragraphs
    const sentences = cleaned.split(/[.!?]+/).filter(s => s.trim().length > 0);
    const paragraphs = [];
    let currentParagraph = '';
    
    for (const sentence of sentences) {
      const trimmed = sentence.trim();
      if (trimmed.length > 0) {
        if (currentParagraph.length + trimmed.length > 200) {
          if (currentParagraph) {
            paragraphs.push(currentParagraph.trim() + '.');
            currentParagraph = trimmed;
          } else {
            currentParagraph = trimmed;
          }
        } else {
          currentParagraph += (currentParagraph ? ' ' : '') + trimmed;
        }
      }
    }
    
    if (currentParagraph) {
      paragraphs.push(currentParagraph.trim() + '.');
    }
    
    return paragraphs.join('\n\n');
  }

  async generateChunkedSummary(pages, filename) {
    const text = pages.join('\n\n');
    const documentTokens = estimateTokens(text, CONFIG.chunking.charsPerToken);

    // Documents that fit in the context window are summarized in a single pass
    const needsChunking = documentTokens > this.textBudget(CONFIG.prompts.documentSummary, CONFIG.maxSummaryLength);

    if (!needsChunking || !CONFIG.chunking.enabled) {
      if (needsChunking) {
        this.log(`⚠️  ${filename} exceeds the context window and chunking is disabled - Ollama will truncate it`);
      }
      this.log(`📄 Document size: ${text.length} characters (~${documentTokens} tokens) - processing as single chunk`);
      return await this.generateSummary(text);
    }

    this.log(`📄 Document size: ${text.length} characters (~${documentTokens} tokens) - splitting into chunks`);

    // Split text into chunks
    const chunks = await this.splitIntoChunks(pages, filename);
    const averageTokens = Math.round(chunks.reduce((sum, chunk) => sum + chunk.tokens, 0) / chunks.length);
    const cuts = {};
    chunks.slice(0, -1).forEach(chunk => { cuts[chunk.endsAt] = (cuts[chunk.endsAt] || 0) + 1; });
    const cutList = Object.entries(cuts).map(([boundary, count]) => `${count} ${boundary}`).join(', ');
    this.log(`📋 Split into ${chunks.length} chunks (~${averageTokens} tokens each${cutList ? `; cut at: ${cutList}` : ''})`);

    // Generate summaries for each chunk
    const chunkSummaries = [];
    for (let i = 0; i < chunks.length; i++) {
      this.log(`📝 Summarizing chunk ${i + 1}/${chunks.length} (${chunks[i].text.length} characters)...`);
      const chunkSummary = await this.generateSummary(chunks[i].text, true);
      chunkSummaries.push(chunkSummary); // Don't add "Chunk X:" prefix
    }

    return await this.combineSummaries(chunkSummaries);
  }

  // Tokens per chunk: the configured size, capped by what fits in the context window
  chunkBudget() {
    const { maxTokensPerChunk, maxChunkSummaryLength } = CONFIG.chunking;
    return Math.min(maxTokensPerChunk, this.textBudget(CONFIG.prompts.chunkSummary, maxChunkSummaryLength));
  }

  // Splits pages with the configured strategy; semantic chunking falls back to structure-based if embeddings fail
  async splitIntoChunks(pages, filename) {
    const { strategy, overlap, minChunkFill, charsPerToken, headingPatterns, semantic = {} } = CONFIG.chunking;
    const options = {
      strategy: strategy === 'semantic' && this.semanticUnavailable ? 'structure' : strategy,
      maxTokens: this.chunkBudget(),
      overlap,
      minFill: minChunkFill,
      charsPerToken,
      headingPatterns,
      semantic: {
        url: new URL('/api/embed', CONFIG.ollamaUrl).href,
        model: semantic.embeddingModel,
        windowSize: semantic.windowSize,
        timeout: CONFIG.timeout
      }
    };

    try {
      return await chunkDocument(pages, options);
    } catch (error) {
      if (options.strategy !== 'semantic') throw error;
      const reason = (error.response && error.response.data && error.response.data.error) || error.message;
      this.log(`⚠️  Semantic chunking failed for ${filename} (${reason}) - using structure-based chunking`);
      // A missing embedding model won't appear mid-run, so stop trying
      if (error.response && error.response.status === 404) this.semanticUnavailable = true;
      return await chunkDocument(pages, { ...options, strategy: 'structure' });
    }
  }

  // Merges chunk summaries into the final summary. When they don't fit in one request, consecutive groups
  // are condensed first, for as many rounds as needed (hierarchical map-reduce).
  async combineSummaries(summaries) {
    const { charsPerToken, maxChunkSummaryLength } = CONFIG.chunking;
    const finalBudget = this.textBudget(CONFIG.prompts.finalSummary, CONFIG.maxSummaryLength);
    const groupBudget = this.textBudget(CONFIG.prompts.finalSummary, maxChunkSummaryLength);

    for (let round = 1; summaries.length > 1 && estimateTokens(summaries.join('\n\n'), charsPerToken) > finalBudget; round++) {
      const groups = groupByTokens(summaries, groupBudget, charsPerToken);
      this.log(`🔄 Condensing ${summaries.length} summaries into ${groups.length} (round ${round})...`);
      const condensed = [];
      for (const group of groups) {
        condensed.push(group.length === 1 ? group[0] :
          await this.callOllama(this.buildPrompt(CONFIG.prompts.finalSummary, maxChunkSummaryLength, group.join('\n\n'))));
      }
      summaries = condensed;
    }

    this.log(`🔄 Generating final summary from ${summaries.length} summaries...`);
    const finalSummary = await this.callOllama(this.buildPrompt(CONFIG.prompts.finalSummary, CONFIG.maxSummaryLength, summaries.join('\n\n')));
    return this.cleanSummaryFormat(finalSummary);
  }

  async processFile(filename) {
    const filePath = path.join(CONFIG.docsFolder, filename);
    const fileExtension = path.extname(filename).toLowerCase();
    const summaryPath = path.join(CONFIG.summariesFolder, filename.replace(fileExtension, '.txt'));

    this.log(`\nProcessing: ${filename}`);

    // Check if summary already exists - this is the primary check
    if (await fs.pathExists(summaryPath)) {
      this.log(`Summary already exists for ${filename}, skipping`);
      return;
    }

    try {
      // Extract text from document
      this.log(`Extracting text from ${filename}...`);
      const pages = await this.extractPagesFromDocument(filePath);

      if (!pages || !pages.some(page => page.trim())) {
        this.log(`Failed to extract text from ${filename}`);
        return;
      }

      const textLength = pages.join('\n\n').length;
      this.log(`Text extracted (${textLength} characters${pages.length > 1 ? `, ${pages.length} pages` : ''})`);

      // Generate summary (with chunking if needed)
      this.log(`Generating summary for ${filename}...`);
      const summary = await this.generateChunkedSummary(pages, filename);

      if (summary.length > CONFIG.maxSummaryLength) {
        this.log(`Summary for ${filename} exceeds ${CONFIG.maxSummaryLength} characters (${summary.length})`);
      }

      // Save summary
      await fs.writeFile(summaryPath, summary, 'utf8');
      this.log(`Summary saved: ${summaryPath} (${summary.length} characters)`);

      this.log(`✓ Completed: ${filename}`);

    } catch (error) {
      this.log(`Error processing ${filename}: ${error.message}`);
    }
  }

  async processFilesSequentially(files) {
    for (const file of files) {
      await this.processFile(file);
    }
  }

  async processFilesParallel(files, concurrency) {
    const chunks = [];
    for (let i = 0; i < files.length; i += concurrency) {
      chunks.push(files.slice(i, i + concurrency));
    }

    for (const chunk of chunks) {
      const promises = chunk.map(file => this.processFile(file));
      await Promise.all(promises);
    }
  }

  async run() {
    // Set start time at the beginning of the run
    this.startTime = new Date().toISOString();
    
    this.log('🚀 Starting Batch Document Summarizer');
    this.log(`📁 Docs folder: ${CONFIG.docsFolder}`);
    this.log(`📝 Summaries folder: ${CONFIG.summariesFolder}`);
    this.log(`🤖 Model: ${CONFIG.model}`);
    this.log(`⚡ Concurrency: ${CONFIG.maxConcurrency}`);
    this.log(`⏱️  Timeout: ${CONFIG.timeout / 1000}s per request`);
    this.log(`📏 Max summary length: ${CONFIG.maxSummaryLength} characters`);
    this.log(`🧠 Context window: ${CONFIG.contextWindow} tokens`);
    this.log(`✂️  Chunking: ${CONFIG.chunking.enabled ? `${CONFIG.chunking.strategy} strategy, up to ${this.chunkBudget()} tokens per chunk` : 'disabled'}`);
    this.log(`📄 Supported formats: PDF, TXT`);
    this.log(`⏰ Started processing at: ${new Date(this.startTime).toLocaleString()}`);

    // Ensure folders exist
    await fs.ensureDir(CONFIG.docsFolder);
    await fs.ensureDir(CONFIG.summariesFolder);

    // Get document files
    const documentFiles = await this.getDocumentFiles();
    
    if (documentFiles.length === 0) {
      this.log('No PDF or TXT files found in docs folder');
      return;
    }

    this.log(`\n📄 Found ${documentFiles.length} document files to process`);
    
    // Check which files actually need processing by looking for missing summaries
    const filesToProcess = [];
    let existingSummaries = 0;
    for (const file of documentFiles) {
      const fileExtension = path.extname(file).toLowerCase();
      const summaryPath = path.join(CONFIG.summariesFolder, file.replace(fileExtension, '.txt'));
      if (!(await fs.pathExists(summaryPath))) {
        filesToProcess.push(file);
      } else {
        existingSummaries++;
      }
    }
    
    this.log(`🔄 ${filesToProcess.length} files need processing`);
    this.log(`📋 ${existingSummaries} files already have summaries`);

    if (filesToProcess.length === 0) {
      this.log('All files have been processed!');
      return;
    }

    // Process files
    try {
      if (CONFIG.maxConcurrency === 1) {
        await this.processFilesSequentially(filesToProcess);
      } else {
        await this.processFilesParallel(filesToProcess, CONFIG.maxConcurrency);
      }
      
      const finishTime = new Date().toISOString();
      this.log('\n🎉 All files processed successfully!');
      this.log(`⏰ Finished processing at: ${new Date(finishTime).toLocaleString()}`);
      
      // Calculate and display duration
      const startDate = new Date(this.startTime);
      const finishDate = new Date(finishTime);
      const duration = finishDate - startDate;
      const hours = Math.floor(duration / (1000 * 60 * 60));
      const minutes = Math.floor((duration % (1000 * 60 * 60)) / (1000 * 60));
      const seconds = Math.floor((duration % (1000 * 60)) / 1000);
      this.log(`⏱️  Total processing time: ${hours}h ${minutes}m ${seconds}s`);
      
    } catch (error) {
      this.log(`\n❌ Error during processing: ${error.message}`);
      this.log('You can restart the script to continue from where it left off');
    }
  }
}

// Handle graceful shutdown
process.on('SIGINT', async () => {
  console.log('\n\n⏹️  Received SIGINT, exiting...');
  process.exit(0);
});

process.on('SIGTERM', async () => {
  console.log('\n\n⏹️  Received SIGTERM, exiting...');
  process.exit(0);
});

// Run the script
const summarizer = new BatchSummarizer();
summarizer.run().catch(error => {
  console.error('Fatal error:', error.message);
  process.exit(1);
}); 