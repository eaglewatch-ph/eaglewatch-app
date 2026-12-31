// components/supervisors-portal/guide/content-tl.tsx
//
// Taglish content for the Supervisors Portal guide — conversational
// Filipino-English as spoken by PH field staff; UI labels stay in English
// exactly as they appear on screen. Mirrors content-en.tsx
// section-for-section and figure-for-figure (section-parity.test.tsx
// enforces it).

import { makeFig } from '@/components/guides/primitives'
import type { GuideSection } from './sections'

const Fig = makeFig('/guides/supervisors-portal')

export const TL_SECTIONS: GuideSection[] = [
  // ── 1 ─────────────────────────────────────────────────────────────
  {
    id: 'getting-around',
    label: 'Paano mag-navigate',
    body: (
      <>
        <p>
          Lahat ng kailangan mo ay nasa ilalim ng dark-blue na{' '}
          <strong>SUPERVISORS PORTAL</strong> header. Sa phone, nasa{' '}
          <strong>bottom bar</strong> ang limang pinakagamit — Dashboard,
          Roster, Daily Reports, Inbox — at ang iba pa ay isang tap
          lang sa loob ng <strong>More</strong>, nakalista sa ilalim ng Guards,
          Duty Hours, Site Records at Help. Sa desktop, naka-grupo ang tabs sa taas: pindutin
          ang <strong>Guards</strong>, <strong>Duty Hours</strong> o{' '}
          <strong>Site Records</strong> para makita ang tabs ng grupo. Ang mga pulang
          bilog na may numero = may naghihintay sa&rsquo;yo (unread
          notifications, pending requests).
        </p>
        <Fig src="nav-home-bottom.png" narrow
          alt="Portal home sa phone na may bottom bar"
          caption="Ang bottom bar sa phone: Dashboard, Roster, Daily Reports, Inbox, at More." />
        <Fig src="nav-more-sheet.png" narrow
          alt="Bukas na More sheet sa phone"
          caption="Ang More sheet — dito nakatago ang ibang sections, isang tap lang." />
        <p>
          Ang <strong>bell</strong> sa kanang itaas ang bilang ng unread mo —
          i-tap para pumunta sa Inbox mo. Kapag higit sa isa ang site mo,
          nasa ilalim ng header ang filters: pumili ng <strong>Detachment</strong>{' '}
          at magbabago agad ang page, sa tab kung nasaan ka. Dala-dala ang napili
          mo sa ibang tabs.
        </p>
        <Fig src="nav-header.png" narrow
          alt="Ang header filter row na bukas ang detachment picker"
          caption="Ang detachment picker. Pagpili mo, diretso nang lilipat at dala-dala sa lahat ng tabs." />
        <ul className="list-inside list-disc space-y-1 pl-2">
          <li><strong>Isa lang ang site mo?</strong> Automatic nang naka-set lahat doon — pati ang mga link sa Dashboard, bukas agad sa site mo, at solo agad bubukas ang DAR.</li>
          <li><strong>Maraming sites?</strong> Gumagana sa lahat ng tabs ang <strong>Detachment</strong> picker — i-tap ang pangalan para iyon lang ang makita, o i-check ang mga gusto mo, tapos <strong>Show … sites</strong>. <strong>All my sites</strong> para ibalik lahat.</li>
          <li><strong>Mga admin:</strong> pwedeng makita ang eksaktong view ng isang supervisor: piliin siya sa <strong>Supervisor</strong>, tapos i-on ang <strong>See it as they do</strong> — ang maliit na &ldquo;(preview) view&rdquo; sa ilalim ng title ang tanging palatandaan na naka-preview ka.</li>
        </ul>
      </>
    ),
  },

  // ── 2 ─────────────────────────────────────────────────────────────
  {
    id: 'home',
    label: 'Dashboard: ang to-do list mo',
    body: (
      <>
        <p>
          Ang Dashboard ang <strong>to-do list</strong> mo. Babatiin ka nito sa
          pangalan mo, tapos may dalawang bahagi: <strong>To do</strong> at{' '}
          <strong>Good to know</strong>.
        </p>
        <p>
          Sa <strong>To do</strong>, may isang row bawat bagay na kailangan ng
          aksyon, at lalabas lang kapag may dapat gawin. Sinasabi ng row kung
          ano at ilan, may hanggang tatlong linya ng detalye at &ldquo;and N
          more&rdquo; para sa iba pa. I-tap ang row para buksan ang tab kung
          saan mo ito aayusin, sa mga site pa rin na pinili mo. Nauuna ang
          urgent (pula), sunod ang mga babala (amber). Ang mga row na puwedeng
          lumabas:
        </p>
        <ul className="list-inside list-disc space-y-1 pl-2">
          <li><strong>Hindi pa na-file ang DAR ngayong araw</strong> — ang mga site na kulang pa at ang status nila, pati ang site na kailangan ng covering supervisor. Pula kapag may lampas na sa deadline.</li>
          <li><strong>Guard requests</strong> na pending o flagged — ang guard, ang type at ang petsa.</li>
          <li><strong>Open AWOL</strong> at <strong>overdue na pagbalik</strong> — parehong pula.</li>
          <li><strong>Manhour audits</strong> na naghihintay ng justification mo. Pula kapag may overdue.</li>
          <li><strong>Mga guard na may expired na 201 document</strong> — laging pula. Bubukas ito sa listahang Expired ng <strong>201 Files</strong>.</li>
          <li><strong>Mga dokumentong mag-e-expire sa loob ng 30 araw</strong> — ang guard, ang dokumento at ilang araw pa. Pula kapag 7 araw o mas kaunti na lang. Bubukas ito sa <strong>201 Files</strong>.</li>
          <li><strong>Mga address na iko-confirm</strong>.</li>
          <li><strong>Mga site na kulang sa guard</strong>.</li>
          <li><strong>Mga site na kulang sa authorized hours</strong> ngayong period. Hindi binibilang ang site na wala pang natapos na shift, o walang anumang naitalang duty hours.</li>
          <li><strong>Mga guard na 7 araw o higit pang tuloy-tuloy ang duty</strong>.</li>
        </ul>
        <p>
          Lalabas lang ang <strong>&ldquo;Nothing needs you right
          now.&rdquo;</strong> kapag na-check ang lahat ng ito at malinis. Kapag
          may hindi na-check, may <strong>&ldquo;Could not check …&rdquo;</strong>{' '}
          na row para doon: buksan ang link at ikaw na mismo ang tumingin.
        </p>
        <Fig src="home-cards.png" narrow
          alt="Ang To do list sa Dashboard"
          caption="Ang To do list: isang row bawat bagay na kailangan ka, nauuna ang urgent (pula). I-tap ang row para ayusin." />
        <p>
          Ang <strong>Good to know</strong> ay mga card sa ibaba ng listahan.
          Laging nandoon ang <strong>My Sites</strong> (may health dot bawat
          site — green kumpleto, amber kulang, pula kritikal). Ang iba ay
          lalabas lang kapag may laman: <strong>Out Guards</strong>,{' '}
          <strong>Sound-off (7-day)</strong> (para sa mga site na kasali),{' '}
          <strong>My Allowance</strong>, <strong>Onboarding</strong>,{' '}
          <strong>Off Today</strong>, <strong>Birthdays</strong>,{' '}
          <strong>Recent Incidents</strong> at ang <strong>Inbox</strong> mo
          (kusa itong babalik kapag may bagong notice).
        </p>
        <Fig src="home-deep-cards.png" narrow
          alt="Ilan sa mga Good to know card sa Dashboard"
          caption="Ilan sa mga Good to know card, sa ibaba ng To do list." />
      </>
    ),
  },

  // ── 3 ─────────────────────────────────────────────────────────────
  {
    id: 'daily-reports',
    label: 'Daily Reports at ang DAR',
    body: (
      <>
        <p>
          Ang DAR (Daily Activity Report) ang pinaka-importanteng gawain mo
          araw-araw: ito ang pirmadong record kung{' '}
          <em>sino ang naka-duty sa bawat post, bawat shift</em>. Dito
          kumukuha ang inspections, payroll timekeeping, at coverage reports —
          kapag luma ang DAR mo, luma rin lahat ng kasunod.
        </p>
        <Fig src="dar-landing.png" narrow
          alt="Daily Reports landing page"
          caption="Daily Reports: ang + DAR ang report ng araw; ang + Augmentation ang side report para sa guard na ipinampalit o idinagdag; ang + Beyond 12 Hours ay para sa guard na lumampas sa 12 oras o sa post na walang tao." />
        <p>
          Buksan ang <strong>+ DAR</strong> para sa site mo. Makikita sa taas
          ang araw, payroll batch at cut-off, at — kung may deadline ang site
          mo — ang <strong>deadline countdown</strong>: green kapag isang oras
          pa o higit, amber kapag wala nang isang oras, pula kapag lampas na.
        </p>
        <Fig src="dar-day.png" narrow
          alt="Ang DAR page na may meta strip at deadline countdown"
          caption="Ang DAR ng araw: meta strip, deadline countdown, tapos isang card bawat post." />
        <p>
          Naka-grupo ang mga post: <strong>Both shifts (DS + NS)</strong>,{' '}
          <strong>Day shift only</strong>, <strong>Night shift only</strong>.
          I-tap ang card para punan:
        </p>
        <ul className="list-inside list-disc space-y-1 pl-2">
          <li><strong>Guard</strong> — pumili mula sa roster mo. Walang tao sa post? Piliin ang <strong>— Unmanned —</strong> at may lalabas na box para sa dahilan. Reliever galing sa ibang site? Gamitin ang <strong>&ldquo;Guard is not part of roster (search any guard)&rdquo;</strong>.</li>
          <li><strong>Status</strong> — Present ang karamihan, kaya nakatago ito sa likod ng <strong>&ldquo;Guard didn&rsquo;t report? Other status (VL, EL, SL, training, …)&rdquo;</strong>. Piliin ang tamang leave/absence code.</li>
          <li><strong>Time in / Time out</strong> — ang aktwal na oras.</li>
        </ul>
        <Fig src="dar-post-card.png" narrow
          alt="Bukas na DAR post card"
          caption="Isang post card: guard, oras, at ang nakatagong Other-status link. Kusang nagse-save habang nagta-type ka." />
        <p>
          <strong>Kusang nagse-save</strong> — mga 3 segundo pagkatapos mong
          mag-type, o pag-alis mo sa field. Bantayan ang &ldquo;Saved&rdquo; sa
          card. Pero ang save ay <strong>draft</strong> pa lang: wala pang
          pirma.
        </p>
        <p>
          Kapag kumpleto na ang araw, i-tap ang <strong>Submit DAR</strong> sa
          ibaba ng page. Iyon ang pirma — nakatatak doon ang pangalan mo at ang
          oras sa bawat post, at iyon ang nagpapadala ng araw sa payroll
          timekeeping. Hangga&rsquo;t hindi mo na-i-submit, hindi pa ito
          binibilang.
        </p>
        <ul className="list-inside list-disc space-y-1 pl-2">
          <li><strong>Kailangan may dahilan muna ang bawat unmanned post.</strong> Kung may kulang, sasabihin ng button kung aling post, at bubuksan niya ito para sa&rsquo;yo.</li>
          <li><strong>Lampas na sa deadline?</strong> Magiging <strong>Submit DAR (late)</strong> ang button at hihingi ito ng dahilan bago tumuloy. Nase-save ang dahilan sa record at nape-notify ang admin — okay lang ang late na may totoong dahilan; ang walang dahilan ang hindi.</li>
          <li><strong>Pagkatapos mag-submit</strong>, <strong>Submitted ✓</strong> na ang button, may oras. Pwede mo pa ring ayusin ang post: may amber na babala sa card at maiitala ang pagbabago bilang <strong>amendment</strong>, nakatago sa audit log ang dating laman. I-tap ulit ang Submit para mapirmahan muli.</li>
          <li><strong>Maraming site ang hawak mo?</strong> May sariling Submit button ang bawat detachment — hindi kasama ang iba kapag isa lang ang sinubmit mo.</li>
        </ul>
        <p>
          Sa ilalim ng mga post: ang <strong>Handover notes</strong> (day at
          night box — ano ang dapat malaman ng papalit na supervisor; kusa ring
          nagse-save) at dalawang print buttons:{' '}
          <strong>Print forecast PDF</strong> (ang plano ng roster sa papel) at{' '}
          <strong>Print physical sign-in sheet</strong> (blangkong oras at pirma
          — ang papel na backup na pipirmahan ng mga guards kapag walang
          signal).
        </p>
        <Fig src="dar-handover-print.png" narrow
          alt="Handover notes at ang dalawang print buttons"
          caption="Handover notes at ang dalawang printout: forecast, at ang physical sign-in sheet (amber na button)." />
        <p>
          Ang side report sa landing page:{' '}
          <strong>Augmentation</strong> (guard na pumalit o dumagdag sa iba, may
          oras at dahilan). May photos ito, at gumagana kahit walang signal —
          makikita mo ang <em>&ldquo;Saved on this
          phone&rdquo;</em> at kusang masesend pagbalik ng koneksyon.
        </p>
      </>
    ),
  },

  // ── 4 ─────────────────────────────────────────────────────────────
  {
    id: 'post-setup',
    label: 'Pag-set up ng mga post',
    body: (
      <>
        <p>
          Bago may makapag-file ng DAR, kailangan may{' '}
          <strong>post table</strong> ang site — ang listahan ng mga totoong
          post na ibibigay sa&rsquo;yo ng DAR araw-araw, isang card bawat post.
          Kapag walang laman ang listahang iyon, walang maipapakita ang DAR at
          hindi talaga maipa-file ang araw. Dito mo iyon binubuo.
        </p>
        <p>
          Ikaw ang nagmumungkahi; <strong>ang admin ang nag-a-approve</strong>.
          Walang ginagawa dito ang kusang nagpapalit ng live na roster. Sinadya
          iyon — ang post table ang pinagbabatayan ng payroll timekeeping at ng
          coverage reports, kaya may pangalawang mata bago ito maging live.
        </p>

        <h3 className="mt-4 font-medium text-gray-900">Saan ito, at ano ang sinasabi ng card</h3>
        <p>
          Nasa <strong>Daily Reports (DAR)</strong> ito, isang asul na{' '}
          <strong>Post setup</strong> card sa ibabaw ng mga submission mo. Ang
          maliit na linya sa ilalim ng title ang status ng site mo, at sulit
          basahin bago mag-tap:
        </p>
        <ul className="list-inside list-disc space-y-1 pl-2">
          <li><strong>&ldquo;No posts yet — set them up&rdquo;</strong> — wala pang kahit ano. Dito magsimula; naka-block ang DAR ng site na ito hangga&rsquo;t hindi ito tapos.</li>
          <li><strong>&ldquo;Draft saved&rdquo;</strong> — may ginagawa ka pa (o ang kasamahan mo sa site na ito) na <em>hindi</em> pa naipapadala. Wala pang tumitingin dito.</li>
          <li><strong>&ldquo;Awaiting admin approval&rdquo;</strong> — naipadala na. Wala ka nang gagawin kundi maghintay; may abiso ka anuman ang maging desisyon.</li>
          <li><strong>&ldquo;Rejected — reopen&rdquo;</strong> — tinanggihan ng admin. Buksan mo at nasa itaas ang dahilan, may <strong>Start from rejected proposal</strong> button para iyon lang ang ayusin mo — hindi mo na uulitin lahat.</li>
          <li>Kung iba ang nakalagay (<strong>Ready</strong>, o <strong>&ldquo;Posts configured — DAR not enabled&rdquo;</strong>), tapos na ang mga post. Pwede mo pa rin itong buksan para magmungkahi ng pagbabago.</li>
        </ul>

        <Fig src="post-setup-card.png" narrow
          alt="Ang Daily Reports page na may asul na Post setup card"
          caption="Daily Reports sa site na wala pang naka-set up — ang asul na card ang pasukan, at ang pangalawang linya ang status." />
        <h3 className="mt-4 font-medium text-gray-900">Ang pinakamabilis: Seed from IDOF</h3>
        <p>
          <em>Huwag</em> mong i-type isa-isa ang 76 na post. May awtorisado nang
          bilang ng day-shift at night-shift na post ang site mo sa bawat araw
          ng linggo — iyon ang nakatala sa IDOF — at ang{' '}
          <strong>Seed from IDOF</strong> ang gumagawa ng rows diretso mula
          doon. Isang post bawat awtorisadong permanenteng slot sa bawat shift,
          at minamarkahan ang bawat post na aktibo lang sa mga araw na talagang
          awtorisado ito.
        </p>
        <p>
          Sa dialog, pwede mong palitan ang code prefix (<strong>DS</strong> at{' '}
          <strong>NS</strong> ang default, kaya DS-01, DS-02, NS-01 …) at
          sinasabi niya kung ilan ang gagawin bago ka pumayag. Kung may laman na
          ang draft, piliin ang <strong>Append</strong> para manatili iyon, o{' '}
          <strong>Replace</strong> para burahin muna lahat.
        </p>
        <p>
          Pansamantala lang ang mga code na nabuo. Palitan mo ng totoong tawag
          sa bawat post kapag nakuha mo na ang listahan ng client — isang click
          lang ang approval ng pagpapalit ng pangalan, kaya hindi ito dahilan
          para ipagpaliban ang setup.
        </p>

        <Fig src="post-setup-seed.png" narrow
          alt="Ang Seed from IDOF dialog, kita ang mga code na gagawin nito"
          caption="Seed from IDOF: itakda ang prefix, tingnan kung anong mga code ang gagawin, tapos Generate." />
        <h3 className="mt-4 font-medium text-gray-900">Tatlo pang paraan</h3>
        <ul className="list-inside list-disc space-y-1 pl-2">
          <li><strong>+ Add row</strong> — isang blangkong post sa bawat pindot. Okay ito sa maliit na site o kapag isa lang ang idadagdag.</li>
          <li><strong>Paste from spreadsheet</strong> — i-paste ang walong column diretso mula sa Excel (code, name, shift, days, DS in, DS out, NS in, NS out). Sinusuri ang bawat linya at ipinapakita sa&rsquo;yo na may <strong>OK</strong> o error <em>bago</em> may maidagdag, at kusang nilalaktawan ang header row. Tinatanggap sa days ang <em>Daily</em>, range tulad ng <em>Mon-Fri</em>, o listahan tulad ng <em>Mon,Wed,Fri</em>.</li>
          <li><strong>Clone from detachment</strong> — kopyahin ang post table ng ibang site na hawak mo. Pumili ng pagkukunan, pindutin ang <strong>Preview posts</strong> para makita ang eksaktong idadagdag, saka mo lang ito i-append.</li>
          <li><strong>Apply template</strong> — ganoon din, pero galing sa naka-save na template imbes na sa live na site.</li>
        </ul>
        <p>
          Sa <em>naka-save</em> na draft nag-a-append ang clone at template,
          kaya kapag may hindi pa na-save na edit, naka-gray ang dalawang button
          na iyon at may paalalang{' '}
          <em>&ldquo;Save your draft before cloning or using templates.&rdquo;</em>{' '}
          I-tap ang <strong>Save draft</strong> at babalik sila.
        </p>

        <h3 className="mt-4 font-medium text-gray-900">Templates — minsan lang ang hirap</h3>
        <p>
          Kapag tama na ang table, itatago ito ng{' '}
          <strong>Save as template</strong> para sa susunod. Lagyan ng pangalan;
          ang mga post na idinagdag o binago ang nase-save (hindi kasama ang
          mga deactivation). Ang template na sine-save mo ay magagamit ng mga
          supervisor na naka-assign sa site na ito; ang sine-save ng admin ay
          magagamit sa buong organisasyon. Sa magkakahawig na site, dalawang
          click na lang ang setup.
        </p>

        <h3 className="mt-4 font-medium text-gray-900">Pagpuno ng isang row</h3>
        <ul className="list-inside list-disc space-y-1 pl-2">
          <li><strong>Code</strong> at <strong>Name</strong> — ang maikling label at ang tawag sa post sa site. Kailangan pareho, at hindi pwedeng magkapareho ang code. Ginagamit pa rin ang code ng post na na-deactivate sa site na ito, kaya gumamit ng iba. Kung ang post na iyon mismo ang gustong ibalik, buksan ang &ldquo;Deactivated posts&rdquo; sa ilalim ng table at pindutin ang Reactivate.</li>
          <li><strong>Shift</strong> — <strong>DS</strong> (araw), <strong>NS</strong> (gabi), o <strong>BOTH</strong> kung may tao ang post buong maghapon at magdamag. Isang beses binibilang ang BOTH na post sa bawat shift.</li>
          <li><strong>Type</strong> — <strong>Permanent</strong> para sa nakatayong post; <strong>Temporary</strong> para sa pansamantala. Ang permanente lang ang sinusukat laban sa awtorisadong bilang.</li>
          <li><strong>Days</strong> — kung anong araw ng linggo umiiral ang post. Isang tap lang ang <strong>Daily</strong>, <strong>Weekdays</strong> at <strong>Weekends</strong>; kung hindi, i-tsek ang mga araw. Ang post na walang araw ay hindi lumalabas sa DAR, kaya kailangan ng kahit isa.</li>
          <li><strong>Cmd role</strong> — markahan ang <strong>DC</strong> (Detachment Commander) at <strong>ADC</strong>. Tig-isa lang ang pwede; laging permanenteng day shift ang DC at permanenteng night shift ang ADC, at kusang naka-set iyon kapag pumili ka.</li>
          <li><strong>Area</strong> — opsyonal na grupo, ginagamit ng inspection rounds. Pumili ng meron na o <strong>+ New area…</strong> at mag-type ng pangalan.</li>
          <li><strong>Hours</strong> — iisang column para sa duty hours ng post; ang shift o mga shift lang na pinapasukan nito ang lumalabas. Ang <strong>Site hours</strong> ay ibig sabihing sinusunod ng post ang karaniwang duty hours ng site. Kapag talagang iba ang post na ito, i-tap ang <strong>Set own hours</strong> at ilagay ang simula at tapos; ang <strong>Use site hours</strong> ang nagbabalik. Kailangan ng sariling oras ang temporary na post. Kapag pinalitan ang shift, nabubura ang oras ng shift na hindi na nito pinapasukan.</li>
        </ul>
        <p>
          May chip ang bawat row para makita mo ang nagalaw mo:{' '}
          <strong>New</strong>, <strong>Changed</strong>, o{' '}
          <strong>Deactivating</strong>. Ang binagong row ay may{' '}
          <strong>Revert</strong> na nagbabalik nito; ang bagong row ay may{' '}
          <strong>Remove</strong>. Para tanggalin ang umiiral na post, gamitin
          ang <strong>Deactivate</strong> — hihingi ito ng nakasulat na
          dahilan, at kailangan iyon; ang <strong>Undo</strong> ang bumabawi
          habang nagda-draft ka pa.
        </p>

        <h3 className="mt-4 font-medium text-foreground">Duplicate, at sabay-sabay na pagbabago</h3>
        <p>
          Ang <strong>Duplicate</strong> sa isang row ay nagdadagdag ng bagong
          row na pareho ang detalye at may susunod na bakanteng code. Hindi
          kinokopya ang command role at anumang note.
        </p>
        <p>
          Para sabay-sabay na baguhin ang ilang post, i-tsek ang mga kahon nila
          (o <strong>Select all</strong>). May lalabas na bar sa ibaba na may{' '}
          <strong>Deactivate</strong> (iisang dahilan para sa lahat; ang mga
          naka-tsek na bagong row ay tinatanggal lang),{' '}
          <strong>Duplicate</strong>, <strong>Set days</strong>,{' '}
          <strong>Set area</strong> at <strong>Use site hours</strong> (nananatili
          sa sariling oras ang mga temporary na post).
        </p>

        <Fig src="post-setup-rows.png" narrow
          alt="Isang bukas na post row, kita lahat ng field"
          caption="Bukas na row. Hayaang nasa site hours ang post maliban kung talagang iba ang oras nito." />
        <h3 className="mt-4 font-medium text-gray-900">Ang counter sa itaas — basahin bago mag-submit</h3>
        <p>
          Ganito ang nakalagay sa gray na bar:{' '}
          <strong>&ldquo;76 DS / 58 NS proposed · IDOF authorizes 76 / 58 ·
          match&rdquo;</strong>. Inihahambing niya ang iminumungkahi mo sa
          awtorisado sa site, sa bawat shift at bawat araw ng linggo —
          labing-apat na kombinasyon, hindi dalawa — at nag-a-update habang
          nagta-type ka.
        </p>
        <ul className="list-inside list-disc space-y-1 pl-2">
          <li>Ang <strong>pulang linya</strong> ang nagsasabi kung saang araw ka <em>lumampas</em> — hal. &ldquo;Sun DS: 8 permanent posts vs 6 authorized&rdquo;. Ito lang ang makakapigil sa approval. Mag-alis ng post sa araw na iyon, o kailangan munang itaas ang awtorisasyon.</li>
          <li>Ang <strong>amber na linya</strong> ay nangangahulugang <em>kulang</em> sa awtorisadong bilang ang araw na iyon. Pinapayagan iyon — impormasyon lang, hindi problema — at walang hinaharangan.</li>
          <li>Ang <strong>&ldquo;Duty-hour change — IDOF link required at approval&rdquo;</strong> ay ibig sabihin binago mo ang in/out na oras ng isang post. Okay lang iyon; ang admin ang magkakabit ng papeles pag-approve.</li>
        </ul>
        <p>
          Ang pag-alis ng post, o pagbawas ng araw dito, ay hindi kailanman
          humihingi ng papeles sa&rsquo;yo. Ang <em>paglampas</em> lang sa
          awtorisadong bilang ang humihingi.
        </p>

        <Fig src="post-setup-counter.png" narrow
          alt="Ang reconciliation counter na may isang pulang over-authorization na linya"
          caption="Anim na day-shift post ang minumungkahi sa Linggong lima lang ang awtorisado — ito lang ang humaharang sa approval." />
        <h3 className="mt-4 font-medium text-gray-900">Pagpapadala, at ang susunod</h3>
        <p>
          Ang <strong>Save draft</strong> ang nagtatago ng ginagawa mo —
          balikan mo kahit kailan. Ang{' '}
          <strong>Submit for approval</strong> ang nagpapadala nito. Kung may
          mali sa estruktura (kulang na pangalan, dobleng code, post na walang
          araw), mananatiling naka-disable ang button at nakalista sa pula ang
          mga problema sa ibabaw ng grid — i-tap ang isa at dadalhin ka nito sa
          maling row.
        </p>
        <p>
          Pagkasubmit, nagiging read-only ang grid at{' '}
          <strong>Awaiting approval</strong> na ang pill. Nagbago ang isip mo, o
          may napansin ka? Ibinabalik ito ng <strong>Withdraw</strong> sa draft
          para maayos mo at maipadala ulit.
        </p>
        <p>
          Naa-abisuhan agad ang mga admin na nakatalaga sa deployment sa
          sandaling mag-submit ka. Kapag nagdesisyon sila,{' '}
          <strong>ikaw</strong> ang inaabisuhan — ikaw mismo, hindi ang buong
          site — kasama ang resulta at, kung tinanggihan, ang dahilan. Ang
          isang <strong>Approve</strong> lang ng admin ang
          nag-aapply ng buong request; wala nang pangalawang hakbang. Ang
          approval ang sandaling nagiging live DAR roster ito; pwede ring
          buksan ng admin ang DAR ng site sa parehong sandali.
        </p>
      </>
    ),
  },

  {
    id: 'inspections',
    label: 'Inspection rounds',
    body: (
      <>
        <p>
          Kung may post inspections ang detachment mo, nakalista sa Inspections
          tab ang mga assigned area mo ngayong shift. Ang pill sa bawat card
          ang orasan — <em>&ldquo;Round 2 of 4 · closes in 1h 10m&rdquo;</em> —
          at ang mga dots (●○○○) ang bilang ng na-file kontra required. Ang
          asul na <strong>&ldquo;Your area today&rdquo;</strong> pill ang area
          na naka-attribute sa&rsquo;yo mula sa DAR ng araw.
        </p>
        <Fig src="insp-home.png" narrow
          alt="Inspections home sa phone"
          caption="Round windows, progress dots, at ang File button bawat post. Ang amber na Draft chip = may naka-save na hindi pa na-submit." />
        <p>I-tap ang <strong>File</strong> sa isang post:</p>
        <ul className="list-inside list-disc space-y-1 pl-2">
          <li>Ang guard sa post ay <strong>prefilled mula sa DAR ng araw</strong> — isa pang dahilan para panatilihing updated ang DAR. I-tap ang <strong>Change</strong> kung iba talaga ang nandoon.</li>
          <li>Sagutin ang checklist. Ang ⚑ sa ilalim ng sagot = magkakaroon ng finding sa admin side ang sagot na &rsquo;yon — sumagot nang tapat; babala lang &rsquo;yon, hindi harang.</li>
          <li>Kusang nag-a-upload ang photos pagkapili mo pa lang — hintayin ang <strong>✓ done</strong> bago mag-submit.</li>
          <li><strong>Kailangan ang GPS</strong>: i-tap ang <strong>Capture Location</strong> at hintayin ang green na &ldquo;Location captured&rdquo;. Kapag pumalya, sasabihin ng error kung ano ang aayusin (permission, nakapatay ang GPS, o lumapit sa bintana) — tapos <strong>Try again</strong>.</li>
        </ul>
        <Fig src="insp-form.png" narrow
          alt="Punong inspection form sa phone"
          caption="Filing na paikot: one-tap na sagot, photos, at ang GPS capture card sa ibaba." />
        <p>
          Ang hindi pa tapos na form ay nagiging <strong>draft sa phone
          mo</strong> — buksan ulit ang parehong post at nandoon pa lahat. Kapag
          naiwan ka sa rounds, kusang magpapaalala ang system (<em>&ldquo;…is
          behind on DS rounds (1 of 3 expected)&rdquo;</em>), at sa katapusan ng
          shift may digest na pupunta sa&rsquo;yo at sa mga admin. Ang mga
          na-file mong check ay lumalabas sa admin Compliance matrix at Findings
          worklist — ang filings mo ang patunay na tumakbo ang rounds mo.
        </p>
      </>
    ),
  },

  // ── 5 ─────────────────────────────────────────────────────────────
  {
    id: 'roster',
    label: 'Roster at guard profiles',
    body: (
      <>
        <p>
          Ang Roster tab ang buong manpower picture mo. Naka-grupo ang mga
          guards sa apat na section — <strong>On Duty Guards</strong>,{' '}
          <strong>Out Guards</strong> (naka-leave, suspended, AWOL-in-process,
          nakabench, o hiniram ng ibang site — inaasahang babalik),{' '}
          <strong>Pending Guards</strong> (bago / for interview / OJT), at{' '}
          <strong>Permanent Out Guards</strong> (nag-resign, na-dismiss, atbp. —
          nakatiklop by default).
        </p>
        <Fig src="roster-matrix.png" narrow
          alt="Ang manpower computation table"
          caption="Ang Manpower Roster Computation Table: required kontra on-duty, reliever math, at ang day-off health check (MDDBDO)." />
        <p>
          Ang summary strip sa taas ang gagawa ng math para sa&rsquo;yo:
          required headcount (mula sa authorization ng site) kontra on-duty, may
          verdict na <strong>LACKING / COMPLETE / WITH DAY-OFF</strong>, ang
          reliever requirement, at ang <strong>days between day-offs</strong>{' '}
          (MDDBDO, ilang araw ang pagitan ng mga day-off ng guards mo — sukatan
          ng pagod). I-tap ang <strong>How this is computed</strong> para buksan
          ang buong computation table.
        </p>
        <p>
          Sa header ng <strong>On Duty</strong> section, ang amber na{' '}
          <strong>⚠ Arrivals due</strong> pill ang bilang ng mga guard na hindi
          pa kumpirmadong nakarating sa post; i-tap para sila lang ang makita,
          at gamitin ang <strong>Record Arrival</strong> kapag nag-report ang
          guard sa tawag o text. Lumalabas lang ang <strong>Sound-off</strong>{' '}
          column ng table kapag may guard doon na may arrival na ipapakita.
        </p>
        <Fig src="roster-onduty.png" narrow
          alt="Ang On Duty section na may arrivals-due pill"
          caption="On Duty Guards na may ⚠ Arrivals due filter at ang Sound-off column bawat guard." />
        <p>May mga mabilisang aksyon bawat row:</p>
        <ul className="list-inside list-disc space-y-1 pl-2">
          <li><strong>Movement</strong> — mag-file ng movement para sa guard na ito (section 6).</li>
          <li><strong>Request</strong> — mag-file ng leave/day-off/transfer request (On Duty lang).</li>
          <li><strong>History</strong> — ang movements at requests ng guard na ito, naka-filter na.</li>
          <li>Ang <strong>Contact</strong> cell ay tap-to-call; ang <strong>+N</strong> badge = may iba pang numero sa loob.</li>
          <li>Ang mga guard na naka-sick / emergency / paternity / maternity leave ay may <strong>+ 3rd Day Update</strong> button — doon i-log ang mga follow-up na tawag mo (sino ang tumawag, kailan, remarks). Ang <strong>Days Due</strong> chip ay nagiging amber sa mismong due date at pula kapag overdue. Kapag babalik na ang guard, i-file ang <strong>Back-to-Duty request</strong> mula sa parehong card.</li>
        </ul>
        <Fig src="roster-actions.png" narrow
          alt="Ang 3rd-Day Leave Update modal"
          caption="Ang 3rd-Day Leave Update: i-log ang mga tawag sa guards na naka-leave, at dito rin ang Back-to-Duty request." />
        <p>
          Mula sa History ng guard, mabubuksan mo ang{' '}
          <strong>limited profile</strong> niya — personal details, contact,
          tenure, warnings at offenses. Ang financial details, dependents, at
          training records ay para sa admin lang.
        </p>
      </>
    ),
  },

  // ── 6 ─────────────────────────────────────────────────────────────
  {
    id: 'movements-requests',
    label: 'Movements at Requests',
    body: (
      <>
        <p>
          Isang page, dalawang listahan. Ang tuntunin:{' '}
          <strong>ang movement ay pag-record ng nangyari na</strong> (nagkasakit
          ang guard, nag-AWOL, nag-back out);{' '}
          <strong>ang request ay paghingi ng pahintulot bago mangyari</strong>{' '}
          (vacation leave, palit ng day-off, transfer). Ang strip sa taas ang
          bilang ng kailangan ng pansin — pending requests, movements na
          hinihintay ma-review, guards na kasalukuyang out — at listahan ng
          magsisimula o babalik ngayong linggo.
        </p>
        <Fig src="mr-overview.png" narrow
          alt="Overview ng Movements at Requests page"
          caption="Tap-able ang summary strip — bawat chip, nagfi-filter ng listahan sa ibaba." />
        <p>
          Sa <strong>New Guard Movement</strong> pwede kang mag-file ng: mga
          leave (Sick / Emergency / Educational / Paternity / Maternity / 201
          Completion / Training), Under Investigation, AWOL (Verified), On Duty
          - Borrowed, Request Back to Duty, at Back Out. Maglagay ng photos
          kapag makakatulong. Ang filing mo ay{' '}
          <em>ipapasa sa admin para i-review</em> — mananatiling{' '}
          <strong>pending</strong> (amber) ang pill hanggang ma-acknowledge
          nila. Tandaan: <strong>walang Vacation Leave dito</strong> — ang VL
          ay dumadaan sa Request.
        </p>
        <p>
          Apat ang pagpipilian sa <strong>New Guard Request</strong>:
        </p>
        <ul className="list-inside list-disc space-y-1 pl-2">
          <li><strong>Vacation Leave</strong> — may date range + ang request letter ng guard (photo o PDF).</li>
          <li><strong>Swap Day-off</strong> — isang araw; mano-notify ang mga co-guards sa site para bumoto.</li>
          <li><strong>Consecutive Day-off</strong> — dalawang magkasunod na rest day (kung pinapayagan ng site).</li>
          <li><strong>Transfer</strong> — lipat sa ibang detachment sa isang effective date.</li>
        </ul>
        <Fig src="mr-tiles.png" narrow
          alt="Ang New Guard Request modal na may guard at request type"
          caption="New Guard Request: piliin muna ang guard, saka ang klase ng request — lalabas ang form sa parehong window." />
        <p>
          Bawat request form, ipinapakita ang <strong>epekto bago ka
          mag-submit</strong>: sino pa ang off sa mga petsang &rsquo;yon, ang
          reliever picture, at isang projection box (<em>&ldquo;⚠ If this
          request is approved&rdquo;</em>). Magtatapos ka sa{' '}
          <strong>recommendation</strong> mo — ✓ Yes, ✗ No, o ⚑ For Revision —
          may kasamang dahilan. Required ang request letter at ang reason.
        </p>
        <Fig src="mr-form.png" narrow
          alt="Punong Vacation Leave request form"
          caption="Isang VL request: mga petsa, letter upload, ang site-impact panel, at ang recommendation mo. Punô pero hindi sini-submit — mag-submit lang kapag totoo." />
        <p>Ano ang ibig sabihin ng mga status pill:</p>
        <div className="overflow-x-auto">
          <table className="w-full border-separate border-spacing-0 text-left text-sm">
            <thead>
              <tr className="text-xs uppercase tracking-wide text-gray-500">
                <th className="border-b py-1.5 pr-3">Status</th>
                <th className="border-b py-1.5">Ibig sabihin</th>
              </tr>
            </thead>
            <tbody className="align-top">
              <tr><td className="border-b py-1.5 pr-3 font-medium">Pending</td><td className="border-b py-1.5">Hinihintay pa ang review ng admin.</td></tr>
              <tr><td className="border-b py-1.5 pr-3 font-medium">Approved</td><td className="border-b py-1.5">Aprubado — <strong>kusang magkakabisa sa mismong start date</strong>. Sa umagang &rsquo;yon magbabago ang status ng guard, at kusang babalik sa On Duty pagkatapos ng swap / consecutive day-off.</td></tr>
              <tr><td className="border-b py-1.5 pr-3 font-medium">Flagged</td><td className="border-b py-1.5">Ibinalik sa&rsquo;yo para ayusin — buksan at i-<strong>Revise</strong>, o i-cancel at mag-file ulit.</td></tr>
              <tr><td className="border-b py-1.5 pr-3 font-medium">Cancelled</td><td className="border-b py-1.5">Ibinalik sa dati. Final na.</td></tr>
            </tbody>
          </table>
        </div>
        <Fig src="mr-statuses.png" narrow
          alt="Mga request row na may status pills"
          caption="Mga request at ang kanilang status pills. I-hover o pindutin nang matagal ang pill para sa kahulugan." />
        <p>
          Habang <strong>pending</strong> ang request, pwede mong{' '}
          <strong>i-Edit</strong> ang mga petsa at reason; kapag iba ang
          babaguhin, i-cancel at mag-file ulit. Pwede mong{' '}
          <strong>i-Cancel</strong> ang sarili mong pending o flagged na request
          kahit kailan. Kapag nagkabisa na ang approved na request, ang admin
          ang magka-cancel — babalik ang guard sa On Duty.
        </p>
      </>
    ),
  },

  // ── 7 ─────────────────────────────────────────────────────────────
  {
    id: 'dmc',
    label: 'DMC at sound-offs',
    body: (
      <>
        <p>
          Ang DMC (Detachment Manhour Chart) ang grid na nakaharap sa payroll:{' '}
          <strong>isang row bawat guard, isang column bawat araw</strong>, buo
          mula sa sound-offs mismo ng mga guards (ang kanilang time-in/time-out
          selfies). Hati ang bawat site sa <strong>Day shift</strong> at{' '}
          <strong>Night shift</strong>. Ang guard na nag-duty sa dalawa ay
          lalabas sa pareho, at ang oras lang ng shift na &rsquo;yon ang bilang
          sa bawat isa; ang maliit na gray na <strong>DS</strong> /{' '}
          <strong>NS</strong> ay araw na nag-duty siya sa kabilang shift. Ang
          italic na <strong>Filled DS</strong> o <strong>Filled NS</strong> row
          sa taas ng bawat section ang nag-duty kumpara sa authorized bawat araw,
          halimbawa <strong>1/2</strong>: <strong>pula</strong> kapag kulang ang
          tapos nang shift, <strong>amber</strong> kapag sobra. Gray muna ang
          kulang na shift habang hindi pa na-submit ang DAR ng araw na
          &rsquo;yon, o kapag kayang punan ng mga naka-duty na guard na walang
          napiling shift ang lahat ng kulang ng araw, day at night pinagsama
          (i-hover ang numero para makita ang pangalan nila). Lahat ng guard ng
          site ang bilang, kahit may search o filter ka. Ang{' '}
          <strong>Total</strong> column ang suma ng bawat row, at ang Grand Total
          row ang suma ng bawat araw.
        </p>
        <p>
          Sa kasalukuyang period, nakalista ang lahat ng guard na naka-assign sa
          site at naka-duty, kahit wala pang oras (nasa ilalim ng{' '}
          <strong>No shift yet</strong>). Para sa kanila, ang{' '}
          <strong>Off</strong> ay na-submit na ang DAR ng site sa araw na
          &rsquo;yon at wala sila doon. Ang gray na <strong>x</strong> ay walang
          record.
        </p>
        <p>
          Nasa taas ang period; bubuksan ng <strong>Custom dates</strong> ang
          dalawang date box. Ang mga count tile ang mismong filter: i-tap para
          gamitin, i-tap ulit para alisin (bilang lang ang{' '}
          <strong>Confirmed</strong> box at hindi ito filter). May sariling maliit na button ang{' '}
          <strong>Day-off</strong> sa ilalim nila. May{' '}
          <strong>DMC signed</strong> o <strong>DMC not signed</strong> sa tabi
          ng pangalan ng site kapag may DMC na para sa period.
        </p>
        <p>
          Ang <strong>Confirm N clean</strong> sa ilalim ng pangalan ng site ay
          sabay-sabay na nagko-confirm ng mga entry na hindi na kailangang
          silipin; ganoon din para sa isang araw ang maliit na check na may
          numero sa hanay ng pangalan ng site. Ang &ldquo;clean&rdquo; ay
          lumipas nang araw na walang flag, walang extension, may bilang na
          oras, walang oras sa duty sa DAR na hindi nabilang, at walang
          pagkakaiba ang DAR at sound-off. Hindi &ldquo;clean&rdquo; ang entry
          na itinama o idinagdag nang mano-mano. Tatanungin ka muna. Ang iba ay
          mananatiling unconfirmed para buksan mo isa-isa, at hindi kasama ang
          sarili mong record. Kapag ang petsang nakikita ay eksaktong isang
          payroll period ng site, bubuksan ng <strong>Print draft DMC</strong>{' '}
          ang preview na may watermark. Hindi ito ang pirmadong DMC: walang
          nase-save, nanu-number o napipirmahan.
        </p>
        <Fig src="dmc-pivot.png" narrow
          alt="Ang Day shift section ng DMC grid, na may ? button sa taas"
          caption="Ang DMC pivot, Day shift section. Ang ? button sa taas ng grid ang magbubukas ng paliwanag sa bawat kulay at marka." />
        <Fig src="dmc-night.png" narrow
          alt="Ang Night shift section ng DMC grid"
          caption="Sa ibaba ng parehong site: ang Night shift section, na may sariling Filled NS row." />
        <p>Mga kulay at marka ng cell (i-tap ang <strong>?</strong> button, &ldquo;What the colours mean&rdquo;):</p>
        <ul className="list-inside list-disc space-y-1 pl-2">
          <li><strong>Amber</strong> — lampas sa authorized hours (duty extension).</li>
          <li><strong>Sky blue</strong> — kulang sa authorized hours (undertime).</li>
          <li><strong>Red</strong> — kailangan ng pansin (kulang ang start o end sound-off, hindi tugma ang oras, day-off conflict).</li>
          <li><strong>Purple</strong> — dobleng sound-off.</li>
          <li><strong>Green dot</strong> — confirmed · <strong>✎</strong> — na-edit · <strong>+</strong> — manually added · <strong>D</strong> — day-off · <strong>Off</strong> — wala sa na-submit na DAR · <strong>x</strong> — walang record.</li>
        </ul>
        <p>
          I-tap ang cell para buksan ang detail card: ang{' '}
          <strong>Start of Duty</strong> at <strong>End of Duty</strong> tabs,
          ang sound-off photo, sino ang nag-submit at kailan, shift, hours
          rendered, at GPS link. Ang amber na <strong>Pending</strong> tab =
          hindi pa na-file ng guard ang side na &rsquo;yon. Kung ano ang
          magagawa mo doon ay depende sa access mo — ang mga SA na naka-assign
          sa site ay pwedeng mag-edit, mag-delete, o mag-file ng kulang na side
          para sa guard (ang pangalan mo ang mairerecord na submitter).
        </p>
        <Fig src="dmc-cell-card.png" narrow
          alt="Ang sound-off cell detail card"
          caption="Detail card ng isang cell: photo, submitter, GPS, at ang Start/End tabs." />
        <p>
          Ang 🔒 <strong>&ldquo;Period closed&rdquo;</strong> badge = naka-lock
          na ang payroll period na &rsquo;yon — lahat ng edit sa grid ay
          haharangin: <em>&ldquo;Payroll period is closed. Ask an admin to
          reopen it.&rdquo;</em> Sinadya &rsquo;yan: na-bill na ang period. Iba
          ang <strong>&ldquo;DMC signed&rdquo;</strong> badge — ang pisikal na
          sign-off document lang ang tinutukoy noon, hindi ang lock. Walang badge
          ang site na wala pang DMC para sa period.
        </p>
      </>
    ),
  },

  // ── 8 ─────────────────────────────────────────────────────────────
  {
    id: 'manhour',
    label: 'Manhour Audits at Deviation',
    body: (
      <>
        <p>
          Ang <strong>Manhour Audits</strong> ay due process bago ang
          disiplina: ikinukumpara ang scans ng biometric time-clock sa pirmado
          mong DAR, at bawat hindi tugma ay nagiging{' '}
          <strong>discrepancy</strong> na ikaw muna ang makakapagpaliwanag.
          Bawat audit ay isang site at payroll period, at magkatabi ang
          dalawang record — <em>DAR (supervisor sign-off)</em> kontra{' '}
          <em>Biometric (deduped event)</em> — na may typed chip bawat
          discrepancy (No Time IN, Undertime, Tardy, Wrong I/O, …).
        </p>
        <Fig src="audits-card.png" narrow
          alt="Audit card na may SLA badge at discrepancy chips"
          caption="Isang audit: bilang ng awaiting/responded, ang SLA badge, at isang row bawat discrepancy." />
        <p>
          May <strong>SLA ka para sumagot</strong> (72 oras by default — nakasaad
          sa header ng page ang sa&rsquo;yo). Nagbibilang pababa ang badge:{' '}
          <em>&ldquo;36h left&rdquo;</em>, nagiging amber pag wala nang 24 oras,
          at pulang <em>&ldquo;SLA overdue&rdquo;</em> pag lampas. Para sumagot,
          i-expand ang discrepancy at{' '}
          <strong>Justify this discrepancy</strong> — ipaliwanag kung bakit iba
          ang biometric sa DAR (na-deploy sa iba ang guard, sira ang machine, …)
          tapos <strong>Submit Justification</strong>. Maraming rows na iisa ang
          dahilan? Ang <strong>Justify All (N)</strong> ang mag-a-apply ng isang
          paliwanag sa lahat ng awaiting na tugma sa filters mo. Pupunta ang
          sagot mo sa admin na magdedesisyon; ang row ay magiging{' '}
          <strong>Awaiting → Responded</strong>.
        </p>
        <Fig src="audits-justify.png" narrow
          alt="Ang justification form sa isang discrepancy"
          caption="Pag-justify: sapat na ang isang malinaw na pangungusap tungkol sa totoong nangyari." />
        <p>
          Ang <strong>Trends</strong> tab ang chart ng mga discrepancy mo sa
          bawat payroll period, bawat site at type — kapag pababa ang linya, mas
          nagkakasundo na ang DAR mo at ang machine.
        </p>
        <p>
          Ang <strong>Manhour Deviation</strong> ang paghahambing ng{' '}
          <strong>authorized kontra actual hours</strong> bawat site ngayong
          period. Ang pulang <strong>▼</strong> = kulang ang na-render na oras
          sa budget ng site (undermanned — tingnan kung may hindi napunang post,
          undertime, o mali ang duty-time reference); ang green na{' '}
          <strong>▲</strong> = sobra (extensions o double duty — dapat ding
          silipin).
        </p>
        <Fig src="deviation.png" narrow
          alt="Ang Manhour Deviation page"
          caption="Authorized kontra Actual kontra Deviation bawat site. Pulang ▼ kulang, green na ▲ sobra." />
        <p>
          Ang site na may authorized hours pero <strong>walang kahit anong
          naitalang duty hours</strong> sa period ay hindi ipinapakitang kulang.
          Hiwalay itong nakalista sa <strong>No hours recorded</strong> at hindi
          kasama sa table at sa mga total, dahil walang maihahambing. Kapag
          walang ibang site na may authorized hours, hindi lalabas ang mga
          number card.
        </p>
      </>
    ),
  },

  // ── 9 ─────────────────────────────────────────────────────────────
  {
    id: 'ddo',
    label: 'DDO — Duty Detail Orders',
    body: (
      <>
        <p>
          Nakalista sa Duty Detail Order tab ang mga generated na Duty Detail Order ng mga
          site mo. Ang <strong>View</strong> ang printable na dokumento (kusang
          mag-aalok mag-Print); ang <strong>PDF</strong> ang download; ang{' '}
          <strong>Copy</strong> ang DDO number. Ang mga status pill:{' '}
          <strong>Current</strong> (green — ang aktibong order),{' '}
          <strong>Superseded</strong> (gray — napalitan na ng mas bago), at{' '}
          <strong>Voided</strong> (pula, may strike-through — i-hover ang pill
          para sa dahilan).
        </p>
        <Fig src="ddo-list.png" narrow
          alt="Ang DDO list na may status pills at ang regeneration panel"
          caption="Ang mga DDO mo na may status pills, at ang request-a-fresh-DDO panel sa taas ng listahan." />
        <p>
          Kapag nagbago ang roster mo, luma na ang kasalukuyang DDO — gamitin
          ang <strong>&ldquo;Roster changed? Request a fresh DDO&rdquo;</strong>:
          i-tap ang <strong>Request regeneration</strong> sa site, sabihin kung
          ano ang nagbago (optional), at mano-notify ang admin para mag-generate
          ulit. Magiging <strong>Requested ✓</strong> ang chip; isang bukas na
          request lang bawat site.
        </p>
      </>
    ),
  },

  // ── Licences ───────────────────────────────────────────────────────
  {
    id: 'licences',
    label: 'Expired na Security Licence',
    body: (
      <>
        <p>
          Dalawang paraan ng pagsabi sa iyo tungkol sa security licence ng mga
          guard. Linggo-linggo, may <strong>isang line-up</strong> ng mga guard
          mo na expired na ang licence, at may maikling notice sa pagitan kapag{' '}
          <em>bagong</em> expired ang licence ng isang guard. May heads-up ka
          rin <strong>30 araw bago</strong> mag-expire ang licence — pareho ang
          reminder na natatanggap ng guard. Ang guard na expired ang licence ay
          dapat off duty.
        </p>
        <p>
          Nasa <strong>201 Files</strong> page ang listahan:
          i-tap ang <strong>Licences</strong> pill (ang iba pang pill ay
          Expiring (30 days), Expired, Newly Renewed at Pending verification).
          Mga guard mo lang ang makikita. May <strong>Last notice</strong> na
          column ang bawat row — ang petsa kung kailan huling sinabihan ang
          guard, o &ldquo;—&rdquo; kung hindi pa — at pulang tag na{' '}
          <strong>Expired — should be off duty</strong> sa mga expired. Ang tag
          na <strong>Renewal in review</strong> ay nangangahulugang may renewal
          nang naghihintay ng HR approval; hindi kasama sa listahan ang mga
          guard na iyon maliban kung i-tick mo ang{' '}
          <strong>Include renewals in review</strong>.
        </p>
        <Fig src="licences.png"
          alt="Ang Licences list na may expired na guard, renewal in review at mga licence na malapit nang mag-expire"
          caption="201 Files → Licences: ang pulang Expired tag, ang Renewal in review tag at ang petsa ng licence ng bawat guard." />
        <Fig src="licences-detail.png"
          alt="Malapitang tingin sa mga column ng licence expiry, renewal, last notice at flags ng Licences list"
          caption="Malapitang tingin sa parehong listahan, para sa maliit na screen: ang petsa ng licence, Renewal in review, Last notice at ang pulang Expired tag, bawat hilera." />
        <p>
          <strong>Mga guard na walang licence date.</strong> Ang guard na hindi
          pa nalalagyan ng licence date ay wala sa alinman sa mga listahang
          ito, kaya walang notice na napupunta sa kanya. Buksan ang{' '}
          <strong>Window</strong> na menu at piliin ang{' '}
          <strong>No licence date</strong> (nakasulat dito kung ilan, halimbawa{' '}
          &ldquo;No licence date (3)&rdquo;) para makita sila. Mga guard lang
          ang nasa listahan, mula sa sarili mong mga detachment. &ldquo;—&rdquo;
          at &ldquo;No date&rdquo; ang nakalagay sa licence expiry, may gray na
          tag na <strong>No licence date on file</strong> ang bawat row, at wala
          na ang Last notice na column. Walang <strong>Notify now</strong> dito
          — walang notice na maipapadala sa guard na walang date, at may linya
          sa ilalim ng mga filter na nagsasabi nito. I-tap ang{' '}
          <strong>File renewed licence photo</strong> sa row ng guard; ang HR
          ang maglalagay ng date, at lilipat na ang guard sa normal na listahan.
        </p>
        <Fig src="licences-no-date.png"
          alt="Ang Licences list sa No licence date na window"
          caption="Ang No licence date na window: mga guard na walang date, walang Notify now, at ang linyang nagsasabing i-file ang litrato ng licence." />
        <Fig src="licences-no-date-detail.png"
          alt="Malapitang tingin sa mga column ng licence expiry at flags sa No licence date na window"
          caption="Malapitang tingin sa parehong window, para sa maliit na screen: No date sa licence expiry at ang gray na tag na No licence date on file sa bawat hilera." />
        <p><strong>Para ipaalala agad sa mga guard — Notify now:</strong></p>
        <ul className="list-inside list-disc space-y-1 pl-2">
          <li>I-tick ang mga guard na gusto mo (ang <strong>Select all rows on this page</strong> na box ay nagti-tick ng buong page). Ipinapakita ng asul na bar kung ilan ang napili; ang <strong>Clear</strong> ay nag-u-untick sa lahat.</li>
          <li>I-tap ang <strong>Notify now</strong>. Gray ito hanggang may na-tick kang kahit isang guard, at gray ulit ito kapag <strong>mahigit 50 guard</strong> ang naka-tick — i-hover at sasabihin nitong &ldquo;Notify at most 50 guards at a time&rdquo; kasama ang bilang ng naka-tick. Puwede kang mag-tick ng mas marami (para sa downloads, hanggang 200), pero mag-untick ng ilan gamit ang <strong>Clear</strong> o mano-mano at magpadala nang tig-50 o mas kaunti.</li>
          <li>Basahin ang tanong na lalabas, tapos i-tap ang <strong>Send now</strong>. Ang bawat guard na due ang licence ay makakatanggap ng notice sa sarili niyang account, at ikaw (HR kapag walang supervisor ang guard) ay makakatanggap din.</li>
          <li><strong>Ang 24-hour rule:</strong> ang guard na na-notify na sa nakaraang 24 oras, o may renewal in review, ay lalaktawan — walang ipapadala nang dalawang beses sa isang araw.</li>
        </ul>
        <p>
          May berdeng linya pagkatapos na magsasabi ng nangyari, halimbawa
          &ldquo;Sent for 3 guards (3 to the supervisor or HR, 2 on the
          guard&rsquo;s own account)&rdquo;. Iba pang puwedeng makita:{' '}
          <strong>already notified in the last 24 hours</strong>,{' '}
          <strong>already waiting for the next daily run (8 am)</strong>,{' '}
          <strong>still sending — will go out with the next daily run (8
          am)</strong>, <strong>not eligible (renewal in review or licence not
          due)</strong>, <strong>not in your detachments</strong>, at{' '}
          <strong>could not be sent — try again tomorrow</strong>. Kung
          lumabas ang &ldquo;Could not send the notices — check your
          connection&rdquo;, subukan ulit; walang ipapadala nang dalawang beses
          sa loob ng 24 oras. Kusang mag-a-update ang{' '}
          <strong>Last notice</strong> na column.
        </p>
        <p><strong>Guard na nag-renew na:</strong></p>
        <ul className="list-inside list-disc space-y-1 pl-2">
          <li>I-tap ang <strong>File renewed licence photo</strong> sa row ng guard, punan ang form at i-attach ang litrato ng bagong licence. Gray ang button habang may renewal nang in review.</li>
          <li>Ipabigay sa guard ang <strong>hard copy</strong> ng mga LESP document sa office — ang office ang magtatabi nito.</li>
          <li>Kung kailangan ng tulong sa renewal, tawagan ang <strong>Training Officer</strong>.</li>
        </ul>
        <h3 className="mt-4 font-medium text-foreground">201 Files: mga petsa at kopya</h3>
        <p>
          Sa <strong>Expiring (30 days)</strong> at <strong>Expired</strong>,
          bawat dokumento ay may expiry date, status at{' '}
          <strong>Submit renewal</strong> (<strong>Renew</strong> sa phone). Ang
          soft copy (ang naka-file na scan) at hard copy (ang original na papel)
          ay nasa ilalim ng pangalan ng guard: i-tap ang <strong>Copies</strong>.
          Sinasabi rin ng button kung ilang original pa ang{' '}
          <strong>to collect</strong> sa guard at ilan ang{' '}
          <strong>overdue</strong>.
        </p>
        <ul className="list-inside list-disc space-y-1 pl-2">
          <li>May isang linya bawat dokumento na may <strong>Soft</strong> at <strong>Hard</strong> na badge, pati ang mga dokumentong na-filter mo sa mga column.</li>
          <li>Kapag nakuha mo na ang original sa guard, i-tap ang <strong>Mark original collected</strong>.</li>
          <li>Nagkamali ng mark? Lalabas ang <strong>Undo collected</strong> sa mga ikaw mismo ang nag-record.</li>
          <li>Ang <strong>Newly Renewed</strong> at <strong>Pending verification</strong> ay may badge pa rin sa bawat hilera.</li>
        </ul>
      </>
    ),
  },

  // ── 10 ────────────────────────────────────────────────────────────
  {
    id: 'notifications-training',
    label: 'Inbox at Training',
    body: (
      <>
        <p>
          Nasa <strong>Inbox</strong> ang mga notification mo, pinakabago sa taas.
          Ang kulay ng kaliwang border ang priority — pula kritikal, amber
          mataas — at ang asul na tuldok ang unread.{' '}
          <strong>Ang pag-tap sa row ay magbubukas ng mismong screen na
          tinutukoy nito</strong> (isang DAR date, isang audit, isang flagged
          na movement) at mamamarkahang read; ang ✓ ay mark-read nang hindi
          umaalis, ang ✕ ay dismiss. Kapag may bagong dumating habang nagbabasa
          ka, may lalabas na &ldquo;N new notifications&rdquo; pill — i-tap para
          mag-refresh.
        </p>
        <Fig src="notifications.png" narrow
          alt="Ang notifications inbox"
          caption="Ang inbox: priority borders, unread dots, at tap-through sa mismong screen." />
        <p>
          Ang <strong>Training</strong> ang onboarding progress ng mga guards
          mo, naka-grupo sa <strong>Overdue / stuck</strong>,{' '}
          <strong>Due soon</strong>, <strong>On track</strong>,{' '}
          <strong>Complete</strong> (nakatiklop hanggang i-tap ang{' '}
          <strong>Show</strong>), bawat card may progress (&ldquo;60% · 3/5
          modules&rdquo;). Computed ang mga state — hindi mo sila
          mae-edit. Kapag overdue o due soon ang isang guard, puwedeng mag-
          <strong>Nudge</strong> ang training team mula sa admin side: sa mga
          supervisor ng site — ikaw — dumarating ang follow-up alert, hindi
          direkta sa guard.
        </p>
        <Fig src="training.png" narrow
          alt="Ang training compliance view"
          caption="Ang onboarding progress ng mga guards mo: nauuna ang overdue at due-soon, bawat isa may progress." />
      </>
    ),
  },

  // ── 11 ────────────────────────────────────────────────────────────
  {
    id: 'faq',
    label: 'Mga madalas itanong (FAQ)',
    body: (
      <>
        <dl className="space-y-3">
          <div>
            <dt className="font-medium text-gray-900">Lampas na ako sa DAR deadline — sayang na ba ang araw?</dt>
            <dd>Hindi. Pwede kang mag-save bilang draft kahit kailan; walang mabubura. Kapag nag-submit ka past deadline, hihingan ka lang muna ng dahilan — magiging <strong>Submit DAR (late)</strong> ang button — at nape-notify ang mga admin. Panatilihing tama ang roster at i-submit agad kapag kaya na.</dd>
          </div>
          <div>
            <dt className="font-medium text-gray-900">Kailangan ko bang i-submit mismo ang sarili kong DAR?</dt>
            <dd>Oo — i-tap ang <strong>Submit DAR</strong> sa ibaba ng page kapag kumpleto na ang araw. Ang save ay nagpapanatili lang nito bilang draft; ang submit ang pirma, at iyon ang nagpapadala ng araw sa payroll timekeeping. Panatilihin itong updated buong shift, tapos pirmahan bago o kasing lapit hangga&rsquo;t maaari sa deadline.</dd>
          </div>
          <div>
            <dt className="font-medium text-gray-900">Bakit hindi ko ma-edit ang DMC cell na ito?</dt>
            <dd>Ang 🔒 &ldquo;Period closed&rdquo; badge = naka-lock na ang payroll period dahil na-bill na ito. Hilingin sa admin na buksan ulit kung talagang kailangan ng correction.</dd>
          </div>
          <div>
            <dt className="font-medium text-gray-900">Bakit nasa roster ko pa rin ang guard na ito?</dt>
            <dd>Ang status ay nagbabago lang sa pamamagitan ng movements at requests. Ang approved na leave ay magkakabisa sa <em>start date</em> nito, hindi sa oras ng approval. Ang guard na pansamantalang out ay mananatili sa <strong>Out Guards</strong> hanggang bumalik (o gawing permanent out). Kapag On Duty ang guard pero may aktibong out-movement sa file, may amber na babala ang roster — i-file ulit o i-re-acknowledge ang movement.</dd>
          </div>
          <div>
            <dt className="font-medium text-gray-900">Ayaw mag-capture ng GPS sa inspection form.</dt>
            <dd>Sasabihin ng error kung alin ang aayusin: payagan ang location sa browser settings, buksan ang location services, o lumapit sa bintana — tapos i-tap ang Try again. Required ang GPS bago maka-submit.</dd>
          </div>
          <div>
            <dt className="font-medium text-gray-900">Saan nakikita ng admin side ang mga trabaho ko?</dt>
            <dd>Lahat ng fina-file mo ay nakikita: ang DARs sa admin DAR dashboard, ang inspection checks sa Compliance matrix at Findings worklist, ang sound-offs sa DMC, ang mga justification sa Crosscheck audits, ang movements at requests sa kanilang admin queues. Ang maayos na pag-file ang paraan para makita ang trabaho mo.</dd>
          </div>
          <div>
            <dt className="font-medium text-gray-900">Sino ang kokontakin ko kapag may mali sa app?</dt>
            <dd>Ang admin / operations office mo. Para sa mga correction ng data (maling DAR row, naka-lock na period, lumang DDO), gamitin muna ang mga in-app na paraan sa guide na ito — nag-iiwan sila ng audit trail, na proteksyon mo rin.</dd>
          </div>
        </dl>
      </>
    ),
  },
]
