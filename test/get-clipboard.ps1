# Print the system clipboard text (for real-fs.mjs to verify "copy absolute path")
Write-Output (Get-Clipboard -Raw)
