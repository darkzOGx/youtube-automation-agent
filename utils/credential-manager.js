const fs = require('fs').promises;
const path = require('path');
const { google } = require('googleapis');
const inquirer = require('inquirer');
const chalk = require('chalk');
const { Logger } = require('./logger');
const { PROVIDERS, GEMINI_MODELS, GEMINI_DEFAULT_MODEL, ANTHROPIC_MODELS, ANTHROPIC_DEFAULT_MODEL } = require('./ai-text-service');

// API keys and OAuth tokens are owner-only (0600). writeFile's mode applies only
// when the file is created, so files written by older versions are tightened too.
async function writePrivateFile(filePath, contents) {
  await fs.writeFile(filePath, contents, { mode: 0o600 });
  await fs.chmod(filePath, 0o600).catch(() => {});
}

class CredentialManager {
  constructor(options = {}) {
    this.logger = new Logger('CredentialManager');
    this.workspaceId = options.workspaceId || 'default';
    this.credentialsPath = options.credentialsPath || path.join(__dirname, '..', 'config', 'credentials.json');
    this.tokensPath = options.tokensPath || path.join(__dirname, '..', 'config', 'tokens.json');
    this.allowEnvFallback = options.allowEnvFallback !== false;
    this.quiet = Boolean(options.quiet);
    this.credentials = {};
    this.tokens = {};
  }

  async initialize() {
    try {
      await this.loadCredentials();
      await this.loadTokens();
      return true;
    } catch (error) {
      this.logger.error('Failed to initialize credentials:', error);
      return false;
    }
  }

  async loadCredentials() {
    try {
      const data = await fs.readFile(this.credentialsPath, 'utf8');
      this.credentials = JSON.parse(data);
    } catch (error) {
      this.credentials = {};
    }
  }

  async loadTokens() {
    try {
      const data = await fs.readFile(this.tokensPath, 'utf8');
      this.tokens = JSON.parse(data);
    } catch (error) {
      this.tokens = {};
    }
  }

  async saveCredentials() {
    await fs.mkdir(path.dirname(this.credentialsPath), { recursive: true });
    await writePrivateFile(this.credentialsPath, JSON.stringify(this.credentials, null, 2));
  }

  async saveTokens() {
    await fs.mkdir(path.dirname(this.tokensPath), { recursive: true });
    await writePrivateFile(this.tokensPath, JSON.stringify(this.tokens, null, 2));
  }

  // YouTube API Authentication
  async setupYouTubeCredentials() {
    console.log(chalk.cyan('\n🎬 YouTube API Setup'));
    console.log(chalk.gray('You need to create a YouTube Data API project in Google Cloud Console'));
    console.log(chalk.gray('Visit: https://console.cloud.google.com/'));
    
    const answers = await inquirer.prompt([
      {
        type: 'input',
        name: 'clientId',
        message: 'Enter your YouTube API Client ID:',
        validate: input => input.length > 0 || 'Client ID is required'
      },
      {
        type: 'password',
        name: 'clientSecret',
        message: 'Enter your YouTube API Client Secret:',
        validate: input => input.length > 0 || 'Client Secret is required'
      },
      {
        type: 'input',
        name: 'redirectUri',
        message: 'Enter your redirect URI:',
        default: 'http://localhost:8080/oauth2callback'
      }
    ]);

    this.credentials.youtube = {
      client_id: answers.clientId,
      client_secret: answers.clientSecret,
      redirect_uris: [answers.redirectUri]
    };

    await this.saveCredentials();
    
    // Authenticate and get tokens
    await this.authenticateYouTube();
    
    console.log(chalk.green('✅ YouTube credentials configured successfully!'));
  }

  async authenticateYouTube() {
    const oauth2Client = new google.auth.OAuth2(
      this.credentials.youtube.client_id,
      this.credentials.youtube.client_secret,
      this.credentials.youtube.redirect_uris[0]
    );

    const scopes = [
      'https://www.googleapis.com/auth/youtube.upload',
      'https://www.googleapis.com/auth/youtube',
      'https://www.googleapis.com/auth/youtube.readonly',
      'https://www.googleapis.com/auth/yt-analytics.readonly',
      'https://www.googleapis.com/auth/youtube.force-ssl'
    ];

    const authUrl = oauth2Client.generateAuthUrl({
      access_type: 'offline',
      scope: scopes,
    });

    console.log(chalk.cyan('\n🔗 Please visit this URL to authorize the application:'));
    console.log(chalk.blue(authUrl));

    const { code } = await inquirer.prompt([
      {
        type: 'input',
        name: 'code',
        message: 'Enter the authorization code:',
        validate: input => input.length > 0 || 'Authorization code is required'
      }
    ]);

    const { tokens } = await oauth2Client.getToken(code);
    oauth2Client.setCredentials(tokens);

    this.tokens.youtube = tokens;
    await this.saveTokens();

    console.log(chalk.green('✅ YouTube authentication completed!'));
  }

  getYouTubeAuth() {
    if (!this.credentials.youtube || !this.tokens.youtube) {
      throw new Error('YouTube credentials not configured');
    }

    const oauth2Client = new google.auth.OAuth2(
      this.credentials.youtube.client_id,
      this.credentials.youtube.client_secret,
      this.credentials.youtube.redirect_uris[0]
    );

    oauth2Client.setCredentials(this.tokens.youtube);
    return oauth2Client;
  }

  getYouTubeClient() {
    const auth = this.getYouTubeAuth();
    return google.youtube({ version: 'v3', auth });
  }

  hasYouTubeScope(scope) {
    const granted = String(this.tokens?.youtube?.scope || '');
    return granted.split(/\s+/).includes(scope);
  }

  // OpenAI API Setup
  async setupOpenAICredentials() {
    console.log(chalk.cyan('\n🤖 OpenAI API Setup'));
    console.log(chalk.gray('Get your API key from: https://platform.openai.com/api-keys'));
    
    const answers = await inquirer.prompt([
      {
        type: 'password',
        name: 'apiKey',
        message: 'Enter your OpenAI API Key:',
        validate: input => input.startsWith('sk-') || 'Invalid OpenAI API key format'
      },
      {
        type: 'list',
        name: 'model',
        message: 'Select your preferred model:',
        choices: [...PROVIDERS.openai.models],
        default: PROVIDERS.openai.defaultModel
      }
    ]);

    this.credentials.openai = {
      apiKey: answers.apiKey,
      model: answers.model
    };

    await this.saveCredentials();
    console.log(chalk.green('✅ OpenAI credentials configured successfully!'));
  }

  // Google Gemini API Setup
  async setupGeminiCredentials() {
    console.log(chalk.cyan('\n💎 Google Gemini API Setup'));
    console.log(chalk.gray('Get your API key from: https://aistudio.google.com/apikey'));

    const answers = await inquirer.prompt([
      {
        type: 'password',
        name: 'apiKey',
        message: 'Enter your Gemini API Key:',
        validate: input => input.length > 0 || 'API key is required'
      },
      {
        type: 'list',
        name: 'model',
        message: 'Select your preferred Gemini model:',
        choices: [...GEMINI_MODELS],
        default: GEMINI_DEFAULT_MODEL
      }
    ]);

    this.credentials.gemini = {
      apiKey: answers.apiKey,
      model: answers.model
    };

    await this.saveCredentials();
    console.log(chalk.green('✅ Gemini credentials configured successfully!'));
  }

  // Anthropic Setup
  async setupAnthropicCredentials() {
    console.log(chalk.cyan('\nAnthropic Claude Setup'));
    console.log(chalk.gray('Get your API key from: https://platform.claude.com/settings/keys'));

    const { apiKey, model } = await inquirer.prompt([
      {
        type: 'password',
        name: 'apiKey',
        mask: '*',
        message: 'Enter your Anthropic API Key:',
        validate: input => input.startsWith('sk-ant-') || 'Invalid Anthropic key format (starts with sk-ant-)'
      },
      {
        type: 'list',
        name: 'model',
        message: 'Choose a model:',
        choices: [...ANTHROPIC_MODELS],
        default: ANTHROPIC_DEFAULT_MODEL
      }
    ]);

    this.credentials.aiProvider = { provider: 'anthropic', apiKey, model };
    await this.saveCredentials();
    console.log(chalk.green('Anthropic configured successfully!'));
  }

  // OpenRouter Setup
  async setupOpenRouterCredentials() {
    console.log(chalk.cyan('\nOpenRouter Setup'));
    console.log(chalk.gray('Get your API key from: https://openrouter.ai/keys'));
    console.log(chalk.gray('One key gives access to 400+ models (OpenAI, Claude, Gemini, Kimi, GLM, etc.)'));

    const answers = await inquirer.prompt([
      {
        type: 'password',
        name: 'apiKey',
        message: 'Enter your OpenRouter API Key:',
        validate: input => input.startsWith('sk-or-') || 'Invalid OpenRouter key format (starts with sk-or-)'
      },
      {
        type: 'list',
        name: 'model',
        message: 'Select default model:',
        choices: [...PROVIDERS.openrouter.models],
        default: PROVIDERS.openrouter.defaultModel
      }
    ]);

    this.credentials.aiProvider = {
      provider: 'openrouter',
      apiKey: answers.apiKey,
      model: answers.model
    };

    await this.saveCredentials();
    console.log(chalk.green('OpenRouter configured successfully!'));
  }

  // Kimi (Moonshot AI) Setup
  async setupKimiCredentials() {
    console.log(chalk.cyan('\nKimi (Moonshot AI) Setup'));
    console.log(chalk.gray('Get your API key from: https://platform.kimi.ai'));

    const answers = await inquirer.prompt([
      {
        type: 'password',
        name: 'apiKey',
        message: 'Enter your Moonshot API Key:',
        validate: input => input.length > 0 || 'API key is required'
      },
      {
        type: 'list',
        name: 'model',
        message: 'Select model:',
        choices: [...PROVIDERS.kimi.models],
        default: PROVIDERS.kimi.defaultModel
      }
    ]);

    this.credentials.aiProvider = {
      provider: 'kimi',
      apiKey: answers.apiKey,
      model: answers.model
    };

    await this.saveCredentials();
    console.log(chalk.green('Kimi credentials configured successfully!'));
  }

  // MiMo (Xiaomi) Setup
  async setupMiMoCredentials() {
    console.log(chalk.cyan('\nMiMo (Xiaomi) Setup'));
    console.log(chalk.gray('Get your API key from: https://mimo.mi.com'));

    const answers = await inquirer.prompt([
      {
        type: 'password',
        name: 'apiKey',
        message: 'Enter your MiMo API Key:',
        validate: input => input.length > 0 || 'API key is required'
      },
      {
        type: 'list',
        name: 'model',
        message: 'Select model:',
        choices: [...PROVIDERS.mimo.models],
        default: PROVIDERS.mimo.defaultModel
      }
    ]);

    this.credentials.aiProvider = {
      provider: 'mimo',
      apiKey: answers.apiKey,
      model: answers.model
    };

    await this.saveCredentials();
    console.log(chalk.green('MiMo credentials configured successfully!'));
  }

  // GLM (Zhipu AI) Setup
  async setupGLMCredentials() {
    console.log(chalk.cyan('\nGLM (Zhipu AI) Setup'));
    console.log(chalk.gray('Get your API key from: https://z.ai'));

    const answers = await inquirer.prompt([
      {
        type: 'password',
        name: 'apiKey',
        message: 'Enter your GLM API Key:',
        validate: input => input.length > 0 || 'API key is required'
      },
      {
        type: 'list',
        name: 'model',
        message: 'Select model:',
        choices: [...PROVIDERS.glm.models],
        default: PROVIDERS.glm.defaultModel
      }
    ]);

    this.credentials.aiProvider = {
      provider: 'glm',
      apiKey: answers.apiKey,
      model: answers.model
    };

    await this.saveCredentials();
    console.log(chalk.green('GLM credentials configured successfully!'));
  }

  // DeepSeek Setup
  async setupDeepSeekCredentials() {
    console.log(chalk.cyan('\nDeepSeek Setup'));
    console.log(chalk.gray('Get your API key from: https://platform.deepseek.com/api_keys'));

    const answers = await inquirer.prompt([
      {
        type: 'password',
        name: 'apiKey',
        message: 'Enter your DeepSeek API Key:',
        validate: input => input.length > 0 || 'API key is required'
      },
      {
        type: 'list',
        name: 'model',
        message: 'Select model:',
        choices: [...PROVIDERS.deepseek.models],
        default: PROVIDERS.deepseek.defaultModel
      }
    ]);

    this.credentials.aiProvider = {
      provider: 'deepseek',
      apiKey: answers.apiKey,
      model: answers.model
    };

    await this.saveCredentials();
    console.log(chalk.green('DeepSeek credentials configured successfully!'));
  }

  // MiniMax (text) Setup
  async setupMiniMaxCredentials() {
    console.log(chalk.cyan('\nMiniMax Setup'));
    console.log(chalk.gray('Get your API key from: https://platform.minimax.io/user-center/basic-information/interface-key'));

    const answers = await inquirer.prompt([
      {
        type: 'password',
        name: 'apiKey',
        message: 'Enter your MiniMax API Key:',
        validate: input => input.length > 0 || 'API key is required'
      },
      {
        type: 'list',
        name: 'model',
        message: 'Select model:',
        choices: [...PROVIDERS.minimax.models],
        default: PROVIDERS.minimax.defaultModel
      }
    ]);

    this.credentials.aiProvider = {
      provider: 'minimax',
      apiKey: answers.apiKey,
      model: answers.model
    };

    await this.saveCredentials();
    console.log(chalk.green('MiniMax credentials configured successfully!'));
  }

  // Azure Speech Services (TTS)
  async setupAzureSpeechCredentials() {
    console.log(chalk.cyan('\n🎙️  Azure Speech Services Setup'));
    console.log(chalk.gray('Create a Speech service in Azure Portal'));
    
    const answers = await inquirer.prompt([
      {
        type: 'input',
        name: 'subscriptionKey',
        message: 'Enter your Azure Speech subscription key:',
        validate: input => input.length > 0 || 'Subscription key is required'
      },
      {
        type: 'input',
        name: 'region',
        message: 'Enter your Azure region:',
        default: 'eastus'
      },
      {
        type: 'list',
        name: 'voice',
        message: 'Select preferred voice:',
        choices: [
          'en-US-JennyNeural',
          'en-US-GuyNeural',
          'en-US-AriaNeural',
          'en-US-DavisNeural',
          'en-US-AmberNeural'
        ],
        default: 'en-US-JennyNeural'
      }
    ]);

    this.credentials.azureSpeech = {
      subscriptionKey: answers.subscriptionKey,
      region: answers.region,
      voice: answers.voice
    };

    await this.saveCredentials();
    console.log(chalk.green('✅ Azure Speech credentials configured successfully!'));
  }

  // Channel Configuration
  async setupChannelConfig() {
    console.log(chalk.cyan('\n📺 Channel Configuration'));
    
    const answers = await inquirer.prompt([
      {
        type: 'input',
        name: 'channelName',
        message: 'Enter your channel name:',
        validate: input => input.length > 0 || 'Channel name is required'
      },
      {
        type: 'input',
        name: 'channelDescription',
        message: 'Enter channel description:',
        default: 'Automated content channel'
      },
      {
        type: 'input',
        name: 'defaultCategory',
        message: 'Enter default video category ID (22 = People & Blogs):',
        default: '22'
      },
      {
        type: 'list',
        name: 'defaultPrivacy',
        message: 'Select default privacy setting:',
        choices: ['public', 'unlisted', 'private'],
        default: 'private'
      },
      {
        type: 'input',
        name: 'websiteUrl',
        message: 'Enter your website URL (optional):'
      },
      {
        type: 'input',
        name: 'businessEmail',
        message: 'Enter business email (optional):'
      }
    ]);

    this.credentials.channel = answers;
    
    // Set environment variables for the application
    this.setEnvIfPresent('CHANNEL_NAME', answers.channelName);
    this.setEnvIfPresent('DEFAULT_PRIVACY_STATUS', answers.defaultPrivacy);
    this.setEnvIfPresent('WEBSITE_URL', answers.websiteUrl);
    this.setEnvIfPresent('BUSINESS_EMAIL', answers.businessEmail);

    await this.saveCredentials();
    console.log(chalk.green('✅ Channel configuration saved successfully!'));
  }

  // Content Configuration
  async setupContentConfig() {
    console.log(chalk.cyan('\n📝 Content Configuration'));
    
    const answers = await inquirer.prompt([
      {
        type: 'checkbox',
        name: 'contentTypes',
        message: 'Select content types to generate:',
        choices: [
          { name: 'Tutorials', value: 'tutorial', checked: true },
          { name: 'Explainers', value: 'explainer', checked: true },
          { name: 'List Videos', value: 'list', checked: true },
          { name: 'Reviews', value: 'review', checked: false },
          { name: 'Stories', value: 'story', checked: false }
        ],
        validate: input => input.length > 0 || 'Select at least one content type'
      },
      {
        type: 'input',
        name: 'competitorChannels',
        message: 'Enter competitor channel IDs (comma-separated):',
        filter: input => input.split(',').map(id => id.trim()).filter(id => id)
      },
      {
        type: 'input',
        name: 'targetAudience',
        message: 'Describe your target audience:',
        default: 'General audience interested in educational content'
      },
      {
        type: 'list',
        name: 'postingFrequency',
        message: 'Select posting frequency:',
        choices: [
          { name: 'Daily', value: 'daily' },
          { name: 'Every other day', value: 'every-2-days' },
          { name: '3 times per week', value: '3-per-week' },
          { name: 'Weekly', value: 'weekly' }
        ],
        default: 'daily'
      },
      {
        type: 'input',
        name: 'preferredPostTime',
        message: 'Preferred posting time (24h format, e.g., 14:00):',
        default: '14:00'
      }
    ]);

    this.credentials.content = answers;
    
    // Set environment variables
    this.setEnvIfPresent('COMPETITOR_CHANNELS', answers.competitorChannels.join(','));
    this.setEnvIfPresent('DEFAULT_AUTHOR', this.credentials.channel?.channelName || 'Content Creator');
    this.setEnvIfPresent('TARGET_AUDIENCE', answers.targetAudience);

    await this.saveCredentials();
    console.log(chalk.green('✅ Content configuration saved successfully!'));
  }

  setEnvIfPresent(key, value) {
    if (value === undefined || value === null || value === '') {
      return;
    }

    process.env[key] = String(value);
  }
  // Validation methods
  hasAITextProvider() {
    if (
      this.credentials.openai?.apiKey ||
      this.credentials.gemini?.apiKey ||
      this.credentials.aiProvider?.apiKey ||
      (this.credentials.aiProvider?.provider && PROVIDERS[this.credentials.aiProvider.provider]?.local)
    ) {
      return true;
    }

    if (!this.allowEnvFallback) {
      return false;
    }

    if (process.env.AI_PROVIDER === 'anthropic' && process.env.ANTHROPIC_API_KEY) {
      return true;
    }

    // Environment-variable based configuration (see utils/ai-text-service.js)
    const envKeys = [
      ...Object.values(PROVIDERS).map(p => p.envKey),
      ...Object.values(PROVIDERS).map(p => p.baseURLEnvKey).filter(Boolean),
      'GEMINI_API_KEY'
    ];
    return envKeys.some(key => process.env[key]);
  }

  hasLocalTTSProvider() {
    if (this.credentials.localTts?.baseURL || this.credentials.edgeTts?.voice || this.credentials.piper?.modelPath) {
      return true;
    }
    if (!this.allowEnvFallback) return false;
    return Boolean(
      process.env.KOKORO_TTS_URL ||
      process.env.LOCAL_TTS_URL ||
      process.env.EDGE_TTS_VOICE ||
      process.env.PIPER_MODEL_PATH
    );
  }

  getSafeCredentialSummary() {
    return {
      workspaceId: this.workspaceId,
      youtubeConfigured: Boolean(this.credentials.youtube?.client_id),
      youtubeAuthenticated: Boolean(this.credentials.youtube && this.tokens.youtube),
      dedicatedAIProvider: Boolean(
        this.credentials.openai?.apiKey ||
        this.credentials.gemini?.apiKey ||
        this.credentials.aiProvider?.provider
      ),
      effectiveAIProvider: this.hasAITextProvider(),
      allowEnvFallback: this.allowEnvFallback
    };
  }

  hasLocalGenerationReady() {
    return this.hasAITextProvider();
  }

  getMissingCredentials() {
    const missing = [];

    if (!this.credentials.youtube) {
      missing.push('youtube');
    }

    if (!this.hasAITextProvider()) {
      missing.push('an AI provider (OpenAI, Gemini, OpenRouter, Kimi, MiMo, GLM, DeepSeek, MiniMax, Ollama, or Local LLM)');
    }

    return missing;
  }

  async validateAll() {
    try {
      await this.loadCredentials();
      await this.loadTokens();
    } catch (error) {
      // Files might not exist yet
    }

    const missing = this.getMissingCredentials();

    if (missing.length > 0) {
      if (!this.quiet) {
        console.log(chalk.yellow(`\n⚠️  Missing credentials for: ${missing.join(', ')}`));
        console.log(chalk.gray('Any one AI provider is enough — run: npm run credentials:setup'));
      }
      return false;
    }

    // Validate YouTube tokens
    if (!this.tokens.youtube) {
      if (!this.quiet) {
        console.log(chalk.yellow('\n⚠️  YouTube authentication required'));
      }
      return false;
    }

    return true;
  }

  async testConnections() {
    console.log(chalk.cyan('\n🔍 Testing API connections...'));
    
    const results = {
      youtube: false,
      openai: false,
      azureSpeech: false
    };

    // Test YouTube API
    try {
      const youtube = this.getYouTubeClient();
      await youtube.channels.list({
        part: 'snippet',
        mine: true
      });
      results.youtube = true;
      console.log(chalk.green('✅ YouTube API connection successful'));
    } catch (error) {
      console.log(chalk.red('❌ YouTube API connection failed'));
      this.logger.error('YouTube API test failed:', error);
    }

    // Test OpenAI API
    if (this.credentials.openai) {
      try {
        const OpenAI = require('openai');
        const openai = new OpenAI({ apiKey: this.credentials.openai.apiKey });

        await openai.models.list();
        results.openai = true;
        console.log(chalk.green('✅ OpenAI API connection successful'));
      } catch (error) {
        console.log(chalk.red('❌ OpenAI API connection failed'));
        this.logger.error('OpenAI API test failed:', error);
      }
    }

    return results;
  }

  // Setup wizard
  async runSetupWizard() {
    console.log(chalk.cyan.bold('\n🚀 YouTube Automation Agent Setup Wizard'));
    console.log(chalk.gray('Let\'s configure your credentials and settings...\n'));

    const setupSteps = [
      { name: '🎬 YouTube API', action: () => this.setupYouTubeCredentials() },
      { name: '🤖 AI Service (OpenAI/Gemini)', action: () => this.setupAIService() },
      { name: '🎙️  Text-to-Speech Service', action: () => this.setupTTSService() },
      { name: '📺 Channel Configuration', action: () => this.setupChannelConfig() },
      { name: '📝 Content Configuration', action: () => this.setupContentConfig() }
    ];

    for (const step of setupSteps) {
      console.log(chalk.cyan(`\n${step.name}`));
      await step.action();
    }

    console.log(chalk.green.bold('\n🎉 Setup completed successfully!'));
    console.log(chalk.cyan('You can now run: npm start'));
    
    // Test connections
    await this.testConnections();
  }

  async setupAIService() {
    const { service } = await inquirer.prompt([
      {
        type: 'list',
        name: 'service',
        message: 'Select your preferred AI service:',
        choices: [
          { name: 'OpenAI (GPT-6.2 Sol)', value: 'openai' },
          { name: 'Google Gemini (Gemini 4 Hydrogen)', value: 'gemini' },
          { name: 'Anthropic Claude', value: 'anthropic' },
          { name: 'OpenRouter (400+ models, one API key)', value: 'openrouter' },
          { name: 'Kimi (Moonshot AI — K3.1 Pro)', value: 'kimi' },
          { name: 'MiMo (Xiaomi — V2.6 Pro)', value: 'mimo' },
          { name: 'GLM (Zhipu AI — GLM-5.3)', value: 'glm' },
          { name: 'DeepSeek (V4.1 Flash)', value: 'deepseek' },
          { name: 'MiniMax (M3.1 Flash)', value: 'minimax' },
          { name: 'Ollama (100% Local & Free)', value: 'ollama' },
          { name: 'Local OpenAI-Compatible (LM Studio / vLLM)', value: 'local_llm' },
        ]
      }
    ]);

    switch (service) {
      case 'openai': return await this.setupOpenAICredentials();
      case 'gemini': return await this.setupGeminiCredentials();
      case 'anthropic': return await this.setupAnthropicCredentials();
      case 'openrouter': return await this.setupOpenRouterCredentials();
      case 'kimi': return await this.setupKimiCredentials();
      case 'mimo': return await this.setupMiMoCredentials();
      case 'glm': return await this.setupGLMCredentials();
      case 'deepseek': return await this.setupDeepSeekCredentials();
      case 'minimax': return await this.setupMiniMaxCredentials();
      case 'ollama': return await this.setupOllamaCredentials();
      case 'local_llm': return await this.setupLocalLLMCredentials();
    }
  }

  async setupOllamaCredentials() {
    console.log(chalk.cyan('\n🦙 Ollama Local Setup (No API key required)'));
    const answers = await inquirer.prompt([
      {
        type: 'input',
        name: 'baseURL',
        message: 'Ollama OpenAI-compatible base URL:',
        default: process.env.OLLAMA_BASE_URL || PROVIDERS.ollama.baseURL
      },
      {
        type: 'input',
        name: 'model',
        message: 'Model name (e.g., llama3.3, qwen2.5:14b, gemma3):',
        default: process.env.OLLAMA_MODEL || PROVIDERS.ollama.defaultModel
      }
    ]);
    this.credentials.aiProvider = {
      provider: 'ollama',
      apiKey: 'ollama',
      baseURL: answers.baseURL.trim(),
      model: answers.model.trim()
    };
    await this.saveCredentials();
    console.log(chalk.green('✅ Ollama local provider configured successfully!'));
  }

  async setupLocalLLMCredentials() {
    console.log(chalk.cyan('\n🖥️  Local OpenAI-Compatible LLM Setup (LM Studio / vLLM)'));
    const answers = await inquirer.prompt([
      {
        type: 'input',
        name: 'baseURL',
        message: 'Local server base URL:',
        default: process.env.LOCAL_LLM_BASE_URL || PROVIDERS.local_llm.baseURL
      },
      {
        type: 'input',
        name: 'model',
        message: 'Model ID served by your local endpoint:',
        default: process.env.LOCAL_LLM_MODEL || PROVIDERS.local_llm.defaultModel
      }
    ]);
    this.credentials.aiProvider = {
      provider: 'local_llm',
      apiKey: 'local-llm',
      baseURL: answers.baseURL.trim(),
      model: answers.model.trim()
    };
    await this.saveCredentials();
    console.log(chalk.green('✅ Local LLM provider configured successfully!'));
  }

  async setupTTSService() {
    const { service } = await inquirer.prompt([
      {
        type: 'list',
        name: 'service',
        message: 'Select your preferred Text-to-Speech service:',
        choices: [
          { name: 'OpenAI TTS (gpt-4o-mini-tts, uses your OpenAI key)', value: 'openai-tts' },
          { name: 'ElevenLabs (highest quality)', value: 'elevenlabs' },
          { name: 'Azure Speech Services', value: 'azure' },
          { name: 'Skip TTS Setup', value: 'skip' }
        ]
      }
    ]);

    if (service === 'openai-tts') {
      console.log(chalk.green('✅ OpenAI TTS will use your existing OpenAI API key'));
    } else if (service === 'elevenlabs') {
      await this.setupElevenLabsCredentials();
    } else if (service === 'azure') {
      await this.setupAzureSpeechCredentials();
    }
  }

  async setupElevenLabsCredentials() {
    console.log(chalk.cyan('\n🎙️  ElevenLabs Setup'));
    console.log(chalk.gray('Get your API key from: https://elevenlabs.io'));

    const answers = await inquirer.prompt([
      {
        type: 'password',
        name: 'apiKey',
        message: 'Enter your ElevenLabs API Key:',
        validate: input => input.length > 0 || 'API key is required'
      },
      {
        type: 'input',
        name: 'voiceId',
        message: 'Enter your preferred Voice ID:',
        validate: input => input.length > 0 || 'Voice ID is required'
      }
    ]);

    this.credentials.elevenLabs = {
      apiKey: answers.apiKey,
      voiceId: answers.voiceId
    };

    await this.saveCredentials();
    console.log(chalk.green('✅ ElevenLabs credentials configured successfully!'));
  }
}

// CLI interface for credential setup
if (require.main === module) {
  const credentialManager = new CredentialManager();
  
  const args = process.argv.slice(2);
  if (args.includes('setup')) {
    credentialManager.runSetupWizard().catch(console.error);
  } else {
    console.log('Usage: node credential-manager.js setup');
  }
}

module.exports = { CredentialManager };
