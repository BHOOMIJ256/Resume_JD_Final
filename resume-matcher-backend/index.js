//resume-matcher-backend/index.js
const express = require('express');
const cors = require('cors');
const multer = require('multer');
const fs = require('fs');
const pdfParse = require('pdf-parse');
const mammoth = require('mammoth');

const { exec } = require('child_process');
const path = require('path');
const AdmZip = require('adm-zip');
const ExcelJS = require('exceljs');

const app = express();

//============================
// LOCAL LLM CONFIGURATION
//============================

// UPDATED: Using single endpoint - let the cluster handle load balancing
const PRIMARY_NODE_ENDPOINT = 'http://172.31.2.41:52415/v1/chat/completions';

// COMMENTED OUT: Round-robin logic (no longer needed for cluster setup)
/*
const NODE_ENDPOINTS = [
  'http://172.31.2.41:52415/v1/chat/completions',
  'http://172.31.1.67:52415/v1/chat/completions' // Second node
];

let currentNodeIndex = 0;
function getNextNode() {
  const node = NODE_ENDPOINTS[currentNodeIndex];
  currentNodeIndex = (currentNodeIndex + 1) % NODE_ENDPOINTS.length; // Round-robin
  return node;
}
*/

const MODEL_NAME = 'llama-3.2-3b';

console.log(`🤖 Using Local LLM`);
console.log(`🔗 Primary LLM Endpoint: ${PRIMARY_NODE_ENDPOINT}`);
console.log(`📊 Load balancing: Handled by cluster (server-side)`);

//============================
// SYSTEM PROMPT
//============================
const SYSTEM_PROMPT = `You are a professional resume analyzer. Compare the resume with the job description and provide:

1. Three key strengths that match the job
2. Three missing skills or requirements
3. A match score from 10-100

Use this EXACT format:

Key Strengths:
- [specific strength matching job requirement]
- [specific strength matching job requirement]
- [specific strength matching job requirement]

Missing Skills:
- [specific missing skill from job requirements]
- [specific missing skill from job requirements]
- [specific missing skill from job requirements]

MATCH_SCORE: [number between 10-100]

Rules:
- Be specific about matches and gaps
- Base score on how well skills/experience align with job requirements
- Higher scores (80+) for strong matches, lower scores (30-) for poor matches`;

// Function to load recent bulk analyses from file on server startup
function loadRecentBulkAnalyses() {
  const recentsFilePath = path.join(__dirname, 'data', 'bulk_recent_results.json');
  try {
    if (fs.existsSync(recentsFilePath)) {
      const data = fs.readFileSync(recentsFilePath, 'utf-8');
      const loadedData = JSON.parse(data);
      console.log(`Loaded ${loadedData.length} recent bulk analyses from file`);
      return loadedData;
    }
  } catch (error) {
    console.error('Error loading recent bulk analyses:', error);
  }
  return [];
}

// Initialize recentBulkAnalyses with data from file
let recentBulkAnalyses = loadRecentBulkAnalyses();


const fileFilter = (req, file, cb) => {
  const allowedFields = ['resume', 'jd', 'job_description', 'jobDescription', 'cv', 'document', 'resumes_zip'];
  const allowedMimeTypes = [
    'application/pdf',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document', // .docx
    'application/msword', // .doc
    'application/zip' // for bulk uploads
  ];
  
  // console.log(`File field: ${file.fieldname}, mimetype: ${file.mimetype}`);
  
  if (!allowedFields.includes(file.fieldname)) {
    console.error(`Unexpected field: ${file.fieldname}. Expected: ${allowedFields.join(', ')}`);
    return cb(new Error(`Unexpected field: ${file.fieldname}. Expected: ${allowedFields.join(', ')}`));
  }
  
  if (!allowedMimeTypes.includes(file.mimetype)) {
    console.error(`Unsupported file type: ${file.mimetype}`);
    return cb(new Error(`Unsupported file type. Please upload PDF or DOCX files only.`));
  }
  
  cb(null, true);
};

const upload = multer({ 
  dest: 'uploads/',
  fileFilter: fileFilter
});

const PORT = 5000;

app.use(cors());
app.use(express.json());

//============================
// LOCAL LLM ANALYSIS FUNCTION
//============================
async function analyzeResumeWithLocalLLM(resumeText, jdText, resumeName = '') {
  try {
    // Truncate texts if they're too long
    const maxLength = 1500; // Reduced for better performance

    //To reduce token usage and ensure response fits in max_tokens
    const truncatedResume = resumeText.length > maxLength ? resumeText.substring(0, maxLength) + "..." : resumeText;
    const truncatedJD = jdText.length > maxLength ? jdText.substring(0, maxLength) + "..." : jdText;
    
    const messages = [
      { role: 'system', content: SYSTEM_PROMPT },
      {
        role: 'user',
        content: `RESUME:\n${truncatedResume}\n\nJOB DESCRIPTION:\n${truncatedJD}\n\nPlease analyze and provide the comparison in the exact format requested.`
      }
    ];

    //Prepare API request
    const requestBody = {
      model: MODEL_NAME,
      messages,
      temperature: 0.1, // Very low temperature for consistency
      max_tokens: 1000, // Increased token limit
      stop: ["</analysis>", "---", "###"] // Better stop tokens
    };

    // UPDATED: Use single endpoint - cluster handles load balancing
    console.log(`🔗 Using cluster endpoint: ${PRIMARY_NODE_ENDPOINT}`);
    
    const response = await fetch(PRIMARY_NODE_ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(requestBody),
      timeout: 45000
    });

    //Sends the LLM request to the cluster endpoint
    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Local LLM API returned status ${response.status}: ${response.statusText}`);
    }
    
    const result = await response.json();
    let content = result.choices[0].message.content || '';
    content = content.replace(/<\|eot_id\|>/g, '').trim();
    
    if (!content || content.trim().length === 0) {
      throw new Error('Local LLM returned empty content');
    }
    
    return content;
  } catch (error) {
    throw new Error(`Local LLM analysis failed: ${error.message}`);
  }
}

//============================
// SCORE EXTRACTION FUNCTION
//============================
function extractMatchScore(analysisText) {
  // console.log('=== SCORE EXTRACTION DEBUG ===');
  // console.log('Full analysis text:', analysisText);
  
  // Try multiple patterns to extract score
  const patterns = [
    /MATCH_SCORE:\s*(\d{1,3})/i,
    /Match Score:\s*(\d{1,3})/i,
    /Score:\s*(\d{1,3})/i,
    /<<MATCH_SCORE:(\d{1,3})>>/i,
    /\b(\d{1,3})\/100\b/i,
    /\b(\d{1,3})%\b/i
  ];
  
  for (const pattern of patterns) {
    const match = analysisText.match(pattern);
    if (match) {
      const score = parseInt(match[1]);
      // console.log(`Score found with pattern ${pattern}: ${score}`);
      if (score >= 10 && score <= 100) {
        return score;
      }
    }
  }
  
  // Fallback: intelligent scoring based on content analysis
  const lowerText = analysisText.toLowerCase();
  let fallbackScore = 50; // Default middle score
  
  // Positive indicators
  const positiveWords = ['strong', 'excellent', 'perfect', 'great', 'good match', 'aligns well', 'experienced'];
  const negativeWords = ['lacking', 'missing', 'no experience', 'weak', 'insufficient', 'poor match'];
  
  let positiveCount = 0;
  let negativeCount = 0;
  
  positiveWords.forEach(word => {
    if (lowerText.includes(word)) positiveCount++;
  });
  
  negativeWords.forEach(word => {
    if (lowerText.includes(word)) negativeCount++;
  });
  
  // Adjust score based on positive/negative sentiment
  fallbackScore += (positiveCount * 10) - (negativeCount * 15);
  fallbackScore = Math.min(Math.max(fallbackScore, 10), 100);
  
  // console.warn(`No valid match score found, using intelligent fallback: ${fallbackScore}`);
  // console.log(`Positive indicators: ${positiveCount}, Negative indicators: ${negativeCount}`);
  return fallbackScore;
}

//============================
// ANALYSIS PARSING FUNCTIONS
//============================
function cleanAnalysisText(analysisText) {
  // Remove score patterns and clean up text
  let cleaned = analysisText
    .replace(/MATCH_SCORE:\s*\d{1,3}/gi, '')
    .replace(/Match Score:\s*\d{1,3}/gi, '')
    .replace(/Score:\s*\d{1,3}/gi, '')
    .replace(/<<MATCH_SCORE:\d{1,3}>>/gi, '')
    .replace(/<\|eot_id\|>/g, '')
    .trim();
  
  // Split into lines and clean up
  const lines = cleaned.split('\n');
  const cleanedLines = [];
  let inValidSection = false;
  
  for (const line of lines) {
    const trimmedLine = line.trim();
    
    // Start of valid sections
    if (trimmedLine.toLowerCase().includes('key strengths:') || 
        trimmedLine.toLowerCase().includes('missing skills:')) {
      inValidSection = true;
      cleanedLines.push(line);
      continue;
    }
    
    // Skip unwanted sections
    if (trimmedLine.toLowerCase().includes('based on') ||
        trimmedLine.toLowerCase().includes('overall') ||
        trimmedLine.toLowerCase().includes('in conclusion') ||
        trimmedLine.toLowerCase().includes('technical skills:')) {
      break;
    }
    
    // Keep bullet points and empty lines within valid sections
    if (inValidSection && (trimmedLine.startsWith('-') || trimmedLine.startsWith('*') || trimmedLine === '')) {
      cleanedLines.push(line);
    }
  }
  
  return cleanedLines.join('\n').trim();
}

// Parse Local LLM response and extract sections
function parseAnalysis(analysisText) {
  try {
    const cleanResponse = cleanAnalysisText(analysisText);
    
    // Initialize sections
    let keyStrengths = '';
    let missingSkills = '';
    
    // Split by sections using regex to find headers
    const sections = cleanResponse.split(/(?=(?:Key Strengths|Missing Skills):\s*)/i);
    
    for (const section of sections) {
      const trimmedSection = section.trim();
      
      if (trimmedSection.toLowerCase().startsWith('key strengths:')) {
        // Extract everything after "Key Strengths:" until we hit another section or end
        const strengthsMatch = trimmedSection.match(/key strengths:\s*([\s\S]*?)(?=(?:missing skills:|$))/i);
        if (strengthsMatch) {
          keyStrengths = strengthsMatch[1].trim();
        }
      } else if (trimmedSection.toLowerCase().startsWith('missing skills:')) {
        // Extract everything after "Missing Skills:" until end
        const missingMatch = trimmedSection.match(/missing skills:\s*([\s\S]*)/i);
        if (missingMatch) {
          missingSkills = missingMatch[1].trim();
        }
      }
    }
    
    return {
      keyStrengths: keyStrengths || 'No key strengths identified',
      missingSkills: missingSkills || 'No missing skills identified',
      fullAnalysis: cleanResponse // Keep full analysis for backward compatibility
    };
  } catch (error) {
    console.error('Error parsing Local LLM analysis:', error);
    // Fallback to original format
    return {
      keyStrengths: 'Error parsing strengths',
      missingSkills: 'Error parsing missing skills',
      fullAnalysis: cleanAnalysisText(analysisText)
    };
  }
}

//============================
// API ENDPOINTS
//============================

// Single resume match endpoint with segregated analysis
app.post('/match', upload.fields([{ name: 'resume' }, { name: 'job_description' }]), async (req, res) => {
  try {
    console.log(`🔍 Processing /match request using Local LLM cluster...`);
    
    const resumeFile = req.files['resume']?.[0];
    const jdFile = req.files['job_description']?.[0];
    const jdText = req.body['jd_text'];

    if (!resumeFile) return res.status(400).json({ error: 'Resume not uploaded' });

    const resumeText = await extractTextFromFile(resumeFile.path, resumeFile.originalname);
    const jobDescText = jdFile 
      ? await extractTextFromFile(jdFile.path, jdFile.originalname)
      : jdText || '';

    if (!jobDescText) return res.status(400).json({ error: 'Job description is required' });

    // Analyze with Local LLM cluster
    const analysisResponse = await analyzeResumeWithLocalLLM(resumeText, jobDescText, resumeFile.originalname);
    const matchScore = extractMatchScore(analysisResponse);
    const parsedAnalysis = parseAnalysis(analysisResponse);
    const verdict = matchScore > 70 ? 'Shortlist' : 'Reject';

    // Clean up
    fs.unlinkSync(resumeFile.path);
    if (jdFile) fs.unlinkSync(jdFile.path);

    console.log(`✅ Match completed: Score ${matchScore}, Verdict: ${verdict}`);

    res.json({
      score: matchScore,
      verdict,
      analysis: parsedAnalysis.fullAnalysis,
      keyStrengths: parsedAnalysis.keyStrengths,
      missingSkills: parsedAnalysis.missingSkills
    });

  } catch (error) {
    console.error('Error in /match endpoint:', error);
    res.status(500).json({ error: 'Server error: ' + error.message });
  }
});

// Cosine similarity-based score endpoint
app.post('/match-basic', upload.fields([{ name: 'resume' }, { name: 'job_description' }]), async (req, res) => {
  try {
    const resumeFile = req.files['resume']?.[0];
    const jdFile = req.files['job_description']?.[0];
    const jdText = req.body['jd_text'];

    if (!resumeFile) return res.status(400).json({ error: 'Resume not uploaded' });

    const resumeText = await extractTextFromFile(resumeFile.path, resumeFile.originalname);
    const jobDescText = jdFile 
      ? await extractTextFromFile(jdFile.path, jdFile.originalname)
      : jdText || '';

    if (!jobDescText) return res.status(400).json({ error: 'Job description is required' });

    // Create unique temporary files with timestamps to avoid conflicts
    const timestamp = Date.now();
    const resumeTempPath = path.join(__dirname, `resume_${timestamp}.txt`);
    const jdTempPath = path.join(__dirname, `jd_${timestamp}.txt`);
    
    // Save to temp files for Python script
    fs.writeFileSync(resumeTempPath, resumeText);
    fs.writeFileSync(jdTempPath, jobDescText);

    // Execute Python script with proper paths
    const pythonCommand = `python3 ${path.join(__dirname, 'match.py')} "${resumeTempPath}" "${jdTempPath}"`;
    
    console.log('Executing Python command:', pythonCommand);

    exec(pythonCommand, (err, stdout, stderr) => {
      // Clean up uploaded files
      try {
        fs.unlinkSync(resumeFile.path);
        if (jdFile) fs.unlinkSync(jdFile.path);
        
        // Clean up temporary files
        fs.unlinkSync(resumeTempPath);
        fs.unlinkSync(jdTempPath);
      } catch (cleanupError) {
        console.error('Cleanup error:', cleanupError);
      }

      if (err) {
        console.error('Python execution error:', err);
        console.error('stderr:', stderr);
        return res.status(500).json({ 
          error: 'Python matching failed: ' + err.message,
          details: stderr
        });
      }

      try {
        const [scoreRaw] = stdout.trim().split('\n');
        const score = parseFloat(scoreRaw);
        
        if (isNaN(score)) {
          throw new Error('Invalid score returned from Python script');
        }
        
        const verdict = score > 0.70 ? 'Shortlist' : 'Reject';

        res.json({ 
          score: Math.round(score * 100), 
          verdict,
          rawScore: score
        });
      } catch (parseError) {
        console.error('Error parsing Python output:', parseError);
        console.error('stdout:', stdout);
        res.status(500).json({ 
          error: 'Failed to parse Python script output',
          output: stdout
        });
      }
    });
  } catch (error) {
    console.error('match-basic endpoint error:', error);
    res.status(500).json({ error: 'Server error: ' + error.message });
  }
});

function getAllResumeFiles(dir) {
  const files = [];

  function scanDirectory(currentDir) {
    try {
      const items = fs.readdirSync(currentDir);

      for (const item of items) {
        const fullPath = path.join(currentDir, item);
        const stat = fs.statSync(fullPath);

        if (stat.isDirectory()) {
          if (!item.startsWith('.') && !item.startsWith('__MACOSX')) {
            scanDirectory(fullPath);
          }
        } else if (stat.isFile()) {
          const ext = path.extname(item).toLowerCase();
          // Accept both .pdf and .docx files
          if ((ext === '.pdf' || ext === '.docx') && stat.size > 0) {
            files.push(fullPath);
          }
        }
      }
    } catch (err) {
      console.error('Error scanning directory:', currentDir, err);
    }
  }

  scanDirectory(dir);
  return files;
}

// Helper function to get all files (for debugging)
function getAllFiles(dir) {
  const files = [];
  
  function scanDirectory(currentDir) {
    try {
      const items = fs.readdirSync(currentDir);
      
      for (const item of items) {
        const fullPath = path.join(currentDir, item);
        const stat = fs.statSync(fullPath);
        
        if (stat.isDirectory()) {
          if (!item.startsWith('.') && !item.startsWith('__MACOSX')) {
            scanDirectory(fullPath);
          }
        } else if (stat.isFile()) {
          files.push(fullPath);
        }
      }
    } catch (err) {
      console.error('Error scanning directory:', currentDir, err);
    }
  }
  
  scanDirectory(dir);
  return files;
}

// Bulk resume analysis endpoint with segregated columns
app.post('/bulk-match', upload.fields([
  { name: 'resumes_zip', maxCount: 1 },
  { name: 'job_description', maxCount: 1 }
]), async (req, res) => {
  const startTime = Date.now();
  console.log(`🚀 Starting bulk analysis using Local LLM cluster at:`, new Date().toLocaleString());
  
  try {
    const zipFile = req.files['resumes_zip']?.[0];
    const jdFile = req.files['job_description']?.[0];
    const jdText = req.body['jd_text'];

    if (!zipFile) return res.status(400).json({ error: 'Zipped resumes not uploaded' });

    // Extract JD text
    let jobDescText = '';
    if (jdFile) {
      try {
        jobDescText = await extractTextFromFile(jdFile.path, jdFile.originalname);
      } catch (err) {
        return res.status(400).json({ error: 'Failed to parse JD file: ' + err.message });
      }
    } else if (jdText) {
      jobDescText = jdText;
    } else {
      return res.status(400).json({ error: 'Job description is required' });
    }

    // Unzip resumes
    const zip = new AdmZip(zipFile.path);
    const tempDir = path.join(__dirname, 'uploads', `bulk_${Date.now()}`);
    if (!fs.existsSync(tempDir)) {
      fs.mkdirSync(tempDir, { recursive: true });
    }

    try {
      zip.extractAllTo(tempDir, true);
      console.log('Zip extracted successfully to:', tempDir);
    } catch (extractError) {
      console.error('Zip extraction error:', extractError);
      fs.unlinkSync(zipFile.path);
      if (jdFile) fs.unlinkSync(jdFile.path);
      return res.status(400).json({ error: 'Failed to extract zip file: ' + extractError.message });
    }

    const files = getAllResumeFiles(tempDir);

    console.log('Resume files found:', files.length);

    if (files.length === 0) {
      const allFiles = getAllFiles(tempDir);
      console.log('All files in directory:', allFiles.length);
      console.log('File types found:', allFiles.map(f => path.extname(f).toLowerCase()));

      fs.unlinkSync(zipFile.path);
      fs.rmSync(tempDir, { recursive: true, force: true });
      if (jdFile) fs.unlinkSync(jdFile.path);
      return res.status(400).json({ 
        error: 'No PDF or DOCX resumes found in zip',
        debug: {
          totalFiles: allFiles.length,
          fileTypes: allFiles.map(f => path.extname(f).toLowerCase()),
          filenames: allFiles.map(f => path.basename(f))
        }
      });
    }

    console.log(`📊 Starting analysis of ${files.length} resumes using Local LLM cluster...`);
    const processingStartTime = Date.now();
    
    const results = [];
    for (let i = 0; i < files.length; i++) {
      const fileStartTime = Date.now();
      const filePath = files[i];
      const filename = path.relative(tempDir, filePath);
      let row = { 
        filename, 
        score: '', 
        verdict: '', 
        keyStrengths: '', 
        missingSkills: '', 
        error: '' 
      };
      
      console.log(`Processing file ${i + 1}/${files.length}: ${filename}`);
      
      try {
        let resumeText = '';
        try {
          resumeText = await extractTextFromFile(filePath, filename);
        } catch (err) {
          row.error = 'File parse error: ' + err.message;
          results.push(row);
          console.log(`❌ File parsing failed for ${filename}: ${err.message}`);
          continue;
        }
        
        try {
          // Use Local LLM cluster analysis
          const analysisResponse = await analyzeResumeWithLocalLLM(resumeText, jobDescText, filename);
          const matchScore = extractMatchScore(analysisResponse);
          const parsedAnalysis = parseAnalysis(analysisResponse);
          const verdict = matchScore > 70 ? 'Shortlist' : 'Reject';
          
          row.score = matchScore;
          row.verdict = verdict;
          row.keyStrengths = parsedAnalysis.keyStrengths;
          row.missingSkills = parsedAnalysis.missingSkills;
          
          const fileEndTime = Date.now();
          const fileProcessingTime = (fileEndTime - fileStartTime) / 1000;
          console.log(`✅ Completed ${filename} - Score: ${matchScore}, Verdict: ${verdict} (${fileProcessingTime.toFixed(2)}s)`);
        } catch (err) {
          row.error = `Local LLM cluster error: ` + err.message;
          console.log(`❌ Local LLM cluster analysis failed for ${filename}: ${err.message}`);
        }
      } catch (err) {
        row.error = 'Unknown error: ' + err.message;
        console.log(`❌ Unknown error for ${filename}: ${err.message}`);
      }
      results.push(row);
    }

    const processingEndTime = Date.now();
    const totalProcessingTime = (processingEndTime - processingStartTime) / 1000;
    console.log(`📈 Analysis completed for all ${files.length} resumes in ${totalProcessingTime.toFixed(2)} seconds`);
    console.log(`⚡ Average time per resume: ${(totalProcessingTime / files.length).toFixed(2)} seconds`);

    // Count results by verdict
    const shortlisted = results.filter(r => r.verdict === 'Shortlist').length;
    const rejected = results.filter(r => r.verdict === 'Reject').length;
    const errors = results.filter(r => r.error).length;
    console.log(`📊 Results Summary: ${shortlisted} Shortlisted, ${rejected} Rejected, ${errors} Errors`);

    // Create Excel with segregated columns
    const workbook = new ExcelJS.Workbook();
    const worksheet = workbook.addWorksheet('Bulk Analysis');
    worksheet.columns = [
      { header: 'Resume Filename', key: 'filename', width: 30 },
      { header: 'Match Score', key: 'score', width: 12 },
      { header: 'Verdict', key: 'verdict', width: 12 },
      { header: 'Key Strengths', key: 'keyStrengths', width: 50 },
      { header: 'Missing Skills', key: 'missingSkills', width: 50 },
      { header: 'Error', key: 'error', width: 30 }
    ];
    
    // Add rows and format cells for better readability
    results.forEach(r => {
      const row = worksheet.addRow(r);
      
      // Set text wrapping for analysis columns
      row.getCell('keyStrengths').alignment = { wrapText: true, vertical: 'top' };
      row.getCell('missingSkills').alignment = { wrapText: true, vertical: 'top' };
    });
    
    // Set row height for better visibility of wrapped text
    worksheet.eachRow((row, rowNumber) => {
      if (rowNumber > 1) { // Skip header row
        row.height = 100; // Adjust height as needed
      }
    });

    const reportFilename = `bulk_report_${Date.now()}.xlsx`;
    const reportPath = path.join(__dirname, 'uploads', reportFilename);
    await workbook.xlsx.writeFile(reportPath);

    const jsonReportFilename = `bulk_report_${Date.now()}.json`;
    const jsonReportPath = path.join(__dirname, 'data', 'bulk_analysis_results', jsonReportFilename);
    
    // Ensure directory exists
    const jsonDir = path.dirname(jsonReportPath);
    if (!fs.existsSync(jsonDir)) {
      fs.mkdirSync(jsonDir, { recursive: true });
    }
    
    // Save JSON data
    try {
      const jsonData = {
        results,
        metadata: {
          jobTitle: req.body.jobName || req.body.job_title || 'Untitled Job',
          generatedAt: new Date().toISOString(),
          totalResumes: results.length,
          shortlisted: results.filter(r => r.verdict === 'Shortlist').length,
          rejected: results.filter(r => r.verdict === 'Reject').length,
          errors: results.filter(r => r.error).length
        }
      };
      
      fs.writeFileSync(jsonReportPath, JSON.stringify(jsonData, null, 2));
      console.log(`📁 JSON report also generated: ${jsonReportFilename}`);
    } catch (jsonError) {
      console.error('Error saving JSON report:', jsonError);
      // Don't fail the whole process if JSON save fails
    }

    console.log(`📁 Excel report generated: ${reportFilename}`);

    // Clean up
    fs.unlinkSync(zipFile.path);
    if (jdFile) fs.unlinkSync(jdFile.path);
    fs.rmSync(tempDir, { recursive: true, force: true });

    // Track in-memory recents list
    recentBulkAnalyses.unshift({
      jobTitle: req.body.jobName || req.body.job_title || 'Untitled Job',
      date: new Date().toLocaleString(),
      reportUrl: `/download-bulk-report/${reportFilename}`,
      resumesProcessed: results.length,
      timestamp: Date.now()
    });
    // Keep up to 50 items in storage
    if (recentBulkAnalyses.length > 50) {
      recentBulkAnalyses.splice(50);
    }

    // Save recent bulk analyses to file
    const recentsFilePath = path.join(__dirname, 'data', 'bulk_recent_results.json');
    const dataDir = path.dirname(recentsFilePath);
    if (!fs.existsSync(dataDir)) {
      fs.mkdirSync(dataDir, { recursive: true });
    }
    try {
      fs.writeFileSync(recentsFilePath, JSON.stringify(recentBulkAnalyses, null, 2));
      console.log('Recent bulk analyses saved successfully');
    } catch (error) {
      console.error('Error saving recent bulk analyses:', error);
    }

    // Final timing log
    const endTime = Date.now();
    const totalTime = (endTime - startTime) / 1000;
    console.log(`🏁 Bulk analysis completed successfully using Local LLM cluster!`);
    console.log(`⏱️  Total time: ${totalTime.toFixed(2)} seconds (${(totalTime / 60).toFixed(2)} minutes)`);
    console.log(`📊 Processed: ${results.length} resumes`);
    console.log(`⚡ Average: ${(totalTime / results.length).toFixed(2)}s per resume`);

    // Send final response
    res.json({
      results,
      reportUrl: `/download-bulk-report/${reportFilename}`,
      processingStats: {
        totalTime: totalTime.toFixed(2),
        totalMinutes: (totalTime / 60).toFixed(2),
        averagePerResume: (totalTime / results.length).toFixed(2),
        totalResumes: results.length,
        shortlisted: results.filter(r => r.verdict === 'Shortlist').length,
        rejected: results.filter(r => r.verdict === 'Reject').length,
        errors: results.filter(r => r.error).length
      }
    });
  } catch (error) {
    const endTime = Date.now();
    const totalTime = (endTime - startTime) / 1000;
    console.error(`❌ Bulk analysis error after ${totalTime.toFixed(2)} seconds:`, error);
    res.status(500).json({ error: 'Server error: ' + error.message });
  }
});

// Endpoint to download the generated Excel report
app.get('/download-bulk-report/:filename', (req, res) => {
  const filename = req.params.filename;
  const filePath = path.join(__dirname, 'uploads', filename);

  if (!fs.existsSync(filePath)) {
    return res.status(404).send('File not found');
  }

  res.download(filePath, filename);
});

app.delete('/delete-report/:filename', (req, res) => {
  console.log('🗑️ Delete request received for:', req.params.filename);
  
  try {
    const { filename } = req.params;
    console.log('📂 Attempting to delete file:', filename);
    
    const filePath = path.join(__dirname, 'uploads', filename);
    console.log('📍 Full file path:', filePath);
    
    // Check if file exists before deleting
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
      console.log('✅ File deleted successfully:', filename);
    } else {
      console.log('⚠️ File not found:', filePath);
    }
    
    // Debug: Check recentBulkAnalyses before modification
    console.log('📊 Recent analyses count before:', recentBulkAnalyses ? recentBulkAnalyses.length : 'undefined');
    
    if (!recentBulkAnalyses) {
      console.log('❌ recentBulkAnalyses is undefined, initializing as empty array');
      recentBulkAnalyses = [];
    }
    
    // Remove from recent bulk analyses array
    const reportUrl = `/download-bulk-report/${filename}`;
    const initialLength = recentBulkAnalyses.length;
    
    // Filter out the deleted report
    recentBulkAnalyses = recentBulkAnalyses.filter(analysis => {
      console.log('🔍 Checking:', analysis.reportUrl, 'vs', reportUrl);
      return analysis.reportUrl !== reportUrl;
    });
    
    console.log(`📈 Removed ${initialLength - recentBulkAnalyses.length} entries from recent analyses`);
    
    // Update the JSON file
    const recentsFilePath = path.join(__dirname, 'data', 'bulk_recent_results.json');
    console.log('💾 Updating JSON file at:', recentsFilePath);
    
    const dataDir = path.dirname(recentsFilePath);
    if (!fs.existsSync(dataDir)) {
      console.log('📁 Creating data directory:', dataDir);
      fs.mkdirSync(dataDir, { recursive: true });
    }
    
    try {
      fs.writeFileSync(recentsFilePath, JSON.stringify(recentBulkAnalyses, null, 2));
      console.log('✅ Updated bulk_recent_results.json after deletion');
    } catch (jsonError) {
      console.error('❌ Error updating recent bulk analyses file:', jsonError);
      // Don't return here, still send success response for file deletion
    }
    
    console.log('🎉 Delete operation completed successfully');
    res.status(200).json({ 
      message: 'Report deleted successfully',
      filename: filename 
    });
    
  } catch (error) {
    console.error('💥 Critical error in delete endpoint:', error);
    console.error('Stack trace:', error.stack);
    res.status(500).json({ error: 'Failed to delete report: ' + error.message });
  }
});

// Endpoint to fetch recent bulk analyses
app.get("/bulk-recents", (req, res) => {
  // Always return the in-memory data which is loaded from file on startup
  res.json(recentBulkAnalyses);
});

// Endpoint to fetch detailed JSON results for a bulk report
// Replace the existing /bulk-details/:reportName endpoint (around line 663) with this:

// Endpoint to fetch detailed JSON results for a bulk report
// Replace the existing /bulk-details/:reportName endpoint (around line 663) with this:

// Endpoint to fetch detailed JSON results for a bulk report
app.get('/bulk-details/:reportName', (req, res) => {
  const reportName = req.params.reportName;
  
  // First try to find the JSON file (if it exists)
  const jsonFilePath = path.join(__dirname, 'data', 'bulk_analysis_results', `${reportName}.json`);
  
  if (fs.existsSync(jsonFilePath)) {
    try {
      const data = fs.readFileSync(jsonFilePath, 'utf-8');
      return res.json(JSON.parse(data));
    } catch (err) {
      console.error("Failed to read JSON report:", err);
    }
  }
  
  // If JSON doesn't exist, try to read from Excel file
  const excelFilePath = path.join(__dirname, 'uploads', `${reportName}.xlsx`);
  
  if (!fs.existsSync(excelFilePath)) {
    console.error(`Neither JSON nor Excel file found for: ${reportName}`);
    return res.status(404).json({ error: 'Detailed report not found' });
  }
  
  try {
    // Read Excel file and convert to JSON format
    const workbook = new ExcelJS.Workbook();
    workbook.xlsx.readFile(excelFilePath).then(() => {
      const worksheet = workbook.getWorksheet('Bulk Analysis');
      const results = [];
      
      // Skip header row (row 1) and process data rows
      worksheet.eachRow((row, rowNumber) => {
        if (rowNumber > 1) { // Skip header
          const result = {
            filename: row.getCell(1).value || '',
            score: row.getCell(2).value || '',
            verdict: row.getCell(3).value || '',
            keyStrengths: row.getCell(4).value || '',
            missingSkills: row.getCell(5).value || '',
            error: row.getCell(6).value || ''
          };
          results.push(result);
        }
      });
      
      console.log(`✅ Successfully read ${results.length} results from Excel file: ${reportName}.xlsx`);
      res.json(results);
      
    }).catch(err => {
      console.error("Failed to read Excel report:", err);
      res.status(500).json({ error: 'Failed to load Excel report data: ' + err.message });
    });
    
  } catch (err) {
    console.error("Failed to process Excel report:", err);
    res.status(500).json({ error: 'Failed to process report data: ' + err.message });
  }
});
//============================
// UTILITY FUNCTIONS
//============================

async function extractTextFromFile(filePath, originalName = '') {
  try {
    // console.log(`Extracting text from: ${filePath}`);
    
    // Get file extension from original filename or file path
    let fileExtension = path.extname(originalName || filePath).toLowerCase();
    
    // console.log('Detected file extension:', fileExtension);

    let extractedText = '';

    if (fileExtension === '.pdf') {
      // console.log(`Extracting PDF text from: ${filePath}`);
      const dataBuffer = fs.readFileSync(filePath);
      const data = await pdfParse(dataBuffer);
      extractedText = data.text;
      // console.log('PDF text extracted successfully, length:', extractedText.length);
      
    } else if (fileExtension === '.docx') {
      // console.log(`Extracting DOCX text from: ${filePath}`);
      const dataBuffer = fs.readFileSync(filePath);
      const result = await mammoth.extractRawText({ buffer: dataBuffer });
      extractedText = result.value;
      // console.log('DOCX text extracted successfully, length:', extractedText.length);
      
      // Log any messages/warnings from mammoth
      if (result.messages.length > 0) {
        // console.log('Mammoth messages:', result.messages);
      }
      
    } else {
      throw new Error(`Unsupported file format: ${fileExtension}. Supported formats: PDF, DOCX`);
    }

    // Clean and validate extracted text
    if (!extractedText || extractedText.trim().length === 0) {
      throw new Error('No text could be extracted from the file');
    }

    return extractedText.trim();

  } catch (error) {
    console.error(`Error extracting text from ${filePath}:`, error);
    throw new Error(`Failed to extract text from file: ${error.message}`);
  }
}

//============================
// HEALTH CHECK & INFO ENDPOINTS
//============================

// Health check endpoint
app.get('/health', (req, res) => {
  res.json({
    status: 'healthy',
    llmMode: 'local',
    endpoint: PRIMARY_NODE_ENDPOINT,
    loadBalancing: 'cluster-managed',
    timestamp: new Date().toISOString()
  });
});

// LLM configuration endpoint
app.get('/llm-config', (req, res) => {
  res.json({
    mode: 'local',
    model: MODEL_NAME,
    endpoint: PRIMARY_NODE_ENDPOINT,
    loadBalancing: 'cluster-managed',
    description: 'Using single endpoint - cluster handles load distribution automatically'
  });
});

app.listen(PORT, () => {
  console.log(`🚀 Server running on http://localhost:${PORT}`);
  console.log(`🤖 Using Local LLM: ${MODEL_NAME}`);
  console.log(`🔗 Primary LLM Endpoint: ${PRIMARY_NODE_ENDPOINT}`);
  console.log(`📊 Load balancing: Cluster-managed (server-side)`);
  console.log(`📋 Available endpoints:`);
  console.log(`   • POST /match - Single resume analysis`);
  console.log(`   • POST /match-basic - Cosine similarity analysis`);
  console.log(`   • POST /bulk-match - Bulk resume analysis`);
  console.log(`   • GET /bulk-recents - Recent bulk analyses`);
  console.log(`   • GET /bulk-details/:reportName - Detailed bulk report`);
  console.log(`   • GET /download-bulk-report/:filename - Download Excel report`);
  console.log(`   • GET /health - Health check`);
  console.log(`   • GET /llm-config - LLM configuration info`);
});