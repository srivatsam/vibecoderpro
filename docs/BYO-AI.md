# Bring your own AI

VibeCoderPro can connect to an OpenAI-compatible API endpoint from **Settings →
Providers → Connect your AI**. Enter the endpoint URL, the model ID your endpoint
expects, and an API key. This works with hosted APIs and self-hosted gateways
such as Portkey or LiteLLM.

The default request format is OpenAI-compatible. The optional provider routing
choice is for gateways such as Portkey that use `x-portkey-provider`; ordinary
OpenAI-compatible endpoints should keep the default. The URL must use HTTPS,
except for services on this computer's loopback address.
An API key can be omitted for an endpoint on this computer's loopback address.

Desktop builds encrypt saved credentials using the operating system’s secure
storage and refuse to save them if it is unavailable. Local web/CLI installs
save credentials in an owner-only local config file; protect that profile and
exclude it from source control. The interface never reads the saved key back;
it only shows whether one is saved and its final four characters. Requests
go to the endpoint you entered, and that provider bills usage directly. Model
availability depends on the endpoint and its account. ChatGPT or Claude consumer
subscriptions do not necessarily include API access.

You can disconnect the endpoint from the same settings card. Connecting a
gateway does not create or include AI credits.
