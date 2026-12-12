// MADE_FOR_KIDS_CHANNELS: comma-separated channel workspace IDs; the main channel is "default".
// This is the channel's default; a video can override it in the review studio.
function channelMadeForKids(workspaceId) {
  return (process.env.MADE_FOR_KIDS_CHANNELS || '')
    .split(',')
    .map(id => id.trim())
    .includes(workspaceId || 'default');
}

module.exports = { channelMadeForKids };
