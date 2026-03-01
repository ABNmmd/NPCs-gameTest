/**
 * GroqClient - Lightweight REST client for Groq's LLM API.
 * Runs entirely in the browser via fetch().
 */
export class GroqClient {
    constructor(apiKey, options = {}) {
        this.apiKey = apiKey;
        this.baseURL = 'https://api.groq.com/openai/v1';
        this.defaultModel = options.model || 'llama-3.3-70b-versatile';
        this.maxTokens = options.maxTokens || 1024;
        this.temperature = options.temperature ?? 0.7;
    }

    /** Update the API key */
    setApiKey(key) {
        this.apiKey = key;
    }

    /** Set the model to use */
    setModel(model) {
        this.defaultModel = model;
    }

    /**
     * Send a chat completion request.
     * @param {Array} messages - Array of { role: 'system'|'user'|'assistant', content: string }
     * @param {Object} options - Override defaults: { model, maxTokens, temperature, jsonMode }
     * @returns {Object} - { content: string, usage: object, model: string }
     */
    async chat(messages, options = {}) {
        if (!this.apiKey) {
            throw new Error('Groq API key not set. Enter your key in the AI Settings panel.');
        }

        const body = {
            model: options.model || this.defaultModel,
            messages,
            max_tokens: options.maxTokens || this.maxTokens,
            temperature: options.temperature ?? this.temperature,
            stream: false
        };

        // JSON mode: force the model to return valid JSON
        if (options.jsonMode) {
            body.response_format = { type: 'json_object' };
        }

        const response = await fetch(`${this.baseURL}/chat/completions`, {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${this.apiKey}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify(body)
        });

        if (!response.ok) {
            const errorData = await response.json().catch(() => ({}));
            const msg = errorData.error?.message || response.statusText;
            throw new Error(`Groq API error (${response.status}): ${msg}`);
        }

        const data = await response.json();
        const choice = data.choices?.[0];

        return {
            content: choice?.message?.content || '',
            finishReason: choice?.finish_reason,
            usage: data.usage,
            model: data.model
        };
    }

    /**
     * Convenience: single prompt → string response.
     */
    async prompt(systemPrompt, userPrompt, options = {}) {
        const messages = [];
        if (systemPrompt) messages.push({ role: 'system', content: systemPrompt });
        messages.push({ role: 'user', content: userPrompt });
        const result = await this.chat(messages, options);
        return result.content;
    }

    /**
     * Convenience: prompt that returns parsed JSON.
     */
    async promptJSON(systemPrompt, userPrompt, options = {}) {
        const content = await this.prompt(systemPrompt, userPrompt, {
            ...options,
            jsonMode: true
        });
        return JSON.parse(content);
    }

    /** Check if the client has an API key set */
    isReady() {
        return !!this.apiKey;
    }
}
