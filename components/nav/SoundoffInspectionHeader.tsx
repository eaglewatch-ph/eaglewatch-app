import SoundoffInspectionTabBar from './SoundoffInspectionTabBar'

/** Title + tab bar shared by every Sound-off & Inspection tab AND its
 *  loading.tsx, so the header never jumps between tabs or while streaming. */
export default function SoundoffInspectionHeader() {
  return (
    <div className="bg-white">
      <div className="px-4 md:px-6 pt-4 sm:pt-6 pb-2">
        <h1 className="text-xl font-bold text-gray-900">Sound-off &amp; Inspection</h1>
        <p className="text-sm text-gray-500 mt-0.5">
          Security assistant duty sound-offs and the store inspections done during them.
        </p>
      </div>
      <SoundoffInspectionTabBar />
    </div>
  )
}
