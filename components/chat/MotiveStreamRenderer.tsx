'use client';

import ReactMarkdown from 'react-markdown';
import { Brain, ShieldAlert, ShieldCheck, Shield } from 'lucide-react';

interface MotiveStreamRendererProps {
    content: string;
    characterName: string;
}

export function MotiveStreamRenderer({ content, characterName }: MotiveStreamRendererProps) {
    if (!content) return null;

    const [profile, ...blocks] = content.trim().split(/^### EVIDENCE[ \t]*\r?$/im);
    const match = profile.trim().match(/^### PSYCH PROFILE[ \t]*\r?\nCore Motivation:[ \t]*(.+)\r?\nTraits:[ \t]*(.+)$/i);
    const coreMotive = match?.[1].trim();
    const traits = Array.from(new Set(match?.[2].split(',').map(t => t.trim()).filter(Boolean)));
    const evidences = blocks.map(block => {
        const fields = block.trim().match(/^Claim:[ \t]*(.+)\r?\nSupport:[ \t]*(.+)\r?\nStrength:[ \t]*(Strong|Moderate|Inferred)$/i);
        return { claim: fields?.[1].trim(), support: fields?.[2].trim(), strength: fields?.[3] || '' };
    });

    // Do not drop unparsed content or show a permanent loader on terminal errors.
    if (!coreMotive || !evidences.length || evidences.some(e => !e.claim || !e.support)) {
        return (
            <div className="prose prose-invert break-words max-w-3xl mx-auto">
                <ReactMarkdown disallowedElements={['img']}>{content}</ReactMarkdown>
            </div>
        );
    }

    return (
        <div className="flex flex-col h-full space-y-6 animate-fade-in w-full max-w-2xl mx-auto">
            {/* Pinned Psych Card */}
            {(coreMotive || traits.length > 0) && (
                <div className="bg-[#111118] border border-rose-500/30 rounded-2xl p-5 shadow-2xl relative overflow-hidden sticky top-4 z-20">
                    <div className="absolute -top-10 -right-10 opacity-5 pointer-events-none">
                        <Brain className="w-40 h-40 text-rose-500" />
                    </div>
                    
                    <div className="flex items-center gap-3 mb-3">
                        <div className="w-8 h-8 rounded-full bg-rose-500/20 flex items-center justify-center border border-rose-500/30 shadow-inner">
                            <Brain className="w-4 h-4 text-rose-400" />
                        </div>
                        <h3 className="text-lg font-bold text-white tracking-wide uppercase">{characterName}</h3>
                    </div>
                    
                    {coreMotive && (
                        <p className="text-rose-100 font-serif mb-4 text-lg">{coreMotive}</p>
                    )}
                    
                    {traits.length > 0 && (
                        <div className="flex flex-wrap gap-2">
                            {traits.map(trait => (
                                <span key={trait} className="px-2.5 py-1 rounded-md bg-rose-950/40 border border-rose-500/20 text-xs font-medium text-rose-300 uppercase tracking-wider shadow-sm">
                                    {trait}
                                </span>
                            ))}
                        </div>
                    )}
                </div>
            )}

            {/* Evidence Stack */}
            <div className="space-y-4">
                {evidences.map((evidence, idx) => (
                    <div key={idx} className="bg-[#0a0a0f] border border-white/5 rounded-xl p-5 shadow-lg relative group transition-all hover:border-rose-500/20">
                        
                        <div className="mb-4">
                            <h4 className="text-white font-medium text-base mb-1 leading-snug">{evidence.claim}</h4>
                        </div>
                        
                        <p className="border-l-2 border-rose-500/50 bg-rose-950/10 py-3 px-4 rounded-r-lg mb-4 font-serif text-gray-300 text-sm">
                            {evidence.support}
                        </p>
                        
                        <div className="flex items-center gap-2 mt-4 pt-4 border-t border-white/5">
                            {evidence.strength.toLowerCase().includes('strong') ? (
                                <ShieldCheck className="w-4 h-4 text-emerald-400" />
                            ) : evidence.strength.toLowerCase().includes('moderate') ? (
                                <Shield className="w-4 h-4 text-yellow-400" />
                            ) : (
                                <ShieldAlert className="w-4 h-4 text-gray-400" />
                            )}
                            <span className="text-xs uppercase tracking-widest font-medium text-gray-500">
                                Evidence: <span className={
                                    evidence.strength.toLowerCase().includes('strong') ? 'text-emerald-400' :
                                    evidence.strength.toLowerCase().includes('moderate') ? 'text-yellow-400' : 'text-gray-400'
                                }>{evidence.strength}</span>
                            </span>
                        </div>
                    </div>
                ))}
            </div>
        </div>
    );
}
