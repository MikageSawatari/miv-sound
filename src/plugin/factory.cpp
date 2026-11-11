#include "plugin_ids.h"
#include "plugin_processor.h"
#include "version.h"
#include "bridge/webview_host.h"

#include "pluginterfaces/vst/ivstaudioprocessor.h"
#include "public.sdk/source/main/pluginfactory.h"

using namespace Steinberg;
using namespace Steinberg::Vst;

#if defined(_WIN32)
extern "C" __declspec(dllexport) std::uint64_t mivSoundTestPendingWebViewCallbacks() noexcept {
  return effetune::vst::pendingWebViewCallbacksForTesting();
}
#endif

#if defined(EFFETUNE_AUTOMATION_HOST_GATE_FIXTURE)
constexpr auto kPluginDisplayName = "mIV Sound Automation Host Gate";
#else
constexpr auto kPluginDisplayName = "mIV Sound";
#endif

BEGIN_FACTORY_DEF("mImageViewer", "https://mikage.to/mimageviewer/", "")

DEF_CLASS2(INLINE_UID_FROM_FUID(effetune::vst::plugin::kProcessorId),
           PClassInfo::kManyInstances, kVstAudioEffectClass, kPluginDisplayName, 0, "Fx",
           EFFETUNE_PLUGIN_VERSION_STR, kVstVersionString,
           effetune::vst::plugin::EffeTuneProcessor::createInstance)

// mIV Sound ships only its audio-effect class; instrument paths stay internal.

END_FACTORY
