// Cache-busted ESM entry for live reloads of the existing local bundle.
// The implementation remains in paper-tools.js; querying it gives Node a new
// module identity so newly registered tools and store functions take effect
// without restarting DSH Desktop.
export * from './paper-tools.js?v=0.1.1-summarize-new-notes'
