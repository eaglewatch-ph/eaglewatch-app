interface Props {
  lat: number
  lng: number
}

export default function StaticMap({ lat, lng }: Props) {
  const delta = 0.015
  const bbox = `${lng - delta},${lat - delta},${lng + delta},${lat + delta}`
  const src = `https://www.openstreetmap.org/export/embed.html?bbox=${bbox}&layer=mapnik&marker=${lat},${lng}`

  return (
    <div className="rounded-xl overflow-hidden border border-gray-200" style={{ height: '240px' }}>
      <iframe
        src={src}
        width="100%"
        height="100%"
        title="Location map"
        loading="lazy"
        style={{ display: 'block' }}
      />
    </div>
  )
}
